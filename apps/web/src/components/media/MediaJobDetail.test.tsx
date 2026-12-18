// @vitest-environment jsdom
// This legacy behavioral suite explicitly tests its original Spanish fixture copy.
/**
 * @file MediaJobDetail.test.tsx
 * @description The detail page shows the full prompt, the timeline, and the
 * failure info; offers cancel only while the job is queued/processing; and
 * once completed, loads the signed result URL into a private preview with a
 * download link.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MediaJobDetail } from './MediaJobDetail';
import { createTranslator } from '@/i18n';
import type { MediaJob } from '@/lib/media-api/types';

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const t = createTranslator('es');

const job = (overrides: Partial<MediaJob> = {}): MediaJob => ({
  id: 'job-1',
  kind: 'image',
  status: 'queued',
  prompt: 'Foto de producto sobre fondo blanco',
  params: { width: 1024, height: 1024 },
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
  createdAt: '2026-09-28T10:00:00Z',
  updatedAt: '2026-09-28T10:00:00Z',
  startedAt: null,
  finishedAt: null,
  submissionUncertainAt: null,
  ...overrides,
});

const jobOk = (j: MediaJob) => ({
  ok: true,
  status: 200,
  json: async () => ({ job: j }),
});

beforeEach(() => {
  mockFetch.mockReset();
  cleanup();
});

describe('MediaJobDetail', () => {
  it('renders the prompt, status badge, and timeline', async () => {
    mockFetch.mockResolvedValue(
      jobOk(
        job({
          status: 'processing',
          startedAt: '2026-09-28T10:01:00Z',
        })
      )
    );
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() =>
      expect(screen.getByText('Foto de producto sobre fondo blanco')).toBeTruthy()
    );
    expect(screen.getByText(t('media.status.processing'))).toBeTruthy();
    expect(screen.getByText(t('media.detail.created'))).toBeTruthy();
    expect(screen.getByText(t('media.detail.started'))).toBeTruthy();
    expect(screen.getByText(t('media.kind.image'))).toBeTruthy();
  });

  it('offers cancel with an optional reason while queued, then refetches', async () => {
    const user = userEvent.setup();
    mockFetch
      .mockResolvedValueOnce(jobOk(job({ status: 'queued' })))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ job: job({ status: 'cancelled' }) }),
      })
      .mockResolvedValue(jobOk(job({ status: 'cancelled' })));
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() =>
      expect(screen.getByLabelText(t('media.detail.cancelReasonLabel'))).toBeTruthy()
    );
    await user.type(
      screen.getByLabelText(t('media.detail.cancelReasonLabel')),
      'Ya no lo necesito'
    );
    await user.click(screen.getByRole('button', { name: t('common.cancel') }));

    await waitFor(() => {
      const calls = mockFetch.mock.calls as Array<[string, RequestInit?]>;
      const cancelCall = calls.find(([url]) => url.endsWith('/cancel'));
      expect(cancelCall).toBeTruthy();
      const [, init] = cancelCall as [string, RequestInit];
      expect(init.method).toBe('POST');
      // The route's origin/CSRF guard requires the mutation header.
      expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'x-tugpt-csrf': '1' });
      expect(JSON.parse(init.body as string)).toEqual({ reason: 'Ya no lo necesito' });
    });
    await waitFor(() => expect(screen.getByText(t('media.status.cancelled'))).toBeTruthy());
  });

  it('hides the cancel control once the job is completed', async () => {
    mockFetch
      .mockResolvedValueOnce(jobOk(job({ status: 'completed' })))
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://storage.example/signed', expiresIn: 300 }),
      });
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() => expect(screen.getByText(t('media.status.completed'))).toBeTruthy());
    expect(screen.queryByLabelText(t('media.detail.cancelReasonLabel'))).toBeNull();
  });

  it('loads the signed URL into a preview with a download link when completed', async () => {
    mockFetch
      .mockResolvedValueOnce(jobOk(job({ status: 'completed', kind: 'image' })))
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://storage.example/signed.png', expiresIn: 300 }),
      });
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() => {
      const img = screen.getByAltText('Foto de producto sobre fondo blanco');
      expect(img.getAttribute('src')).toBe('https://storage.example/signed.png');
    });
    const download = screen.getByRole('link', { name: t('media.detail.download') });
    expect(download.getAttribute('href')).toBe('https://storage.example/signed.png');

    const calls = mockFetch.mock.calls as Array<[string, RequestInit?]>;
    const [resultUrl] = calls.find(([url]) => url.endsWith('/result')) as [string];
    expect(resultUrl).toBe('/api/v1/media/jobs/job-1/result');
  });

  it('renders a video element with controls for video results', async () => {
    mockFetch
      .mockResolvedValueOnce(jobOk(job({ status: 'completed', kind: 'video' })))
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://storage.example/signed.mp4', expiresIn: 300 }),
      });
    const { container } = render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() => {
      const video = container.querySelector('video');
      expect(video?.getAttribute('src')).toBe('https://storage.example/signed.mp4');
      expect(video?.hasAttribute('controls')).toBe(true);
    });
  });

  it('shows an uncertain submission as confirming — never as a failure — and offers cancel with the provider note', async () => {
    mockFetch.mockResolvedValue(jobOk(job({
      kind: 'video', status: 'submission_uncertain',
      errorCode: 'SUBMISSION_UNCERTAIN', errorReason: 'internal detail',
      submissionUncertainAt: '2026-09-28T10:01:00Z',
    })));
    render(<MediaJobDetail jobId="job-1" />);
    expect(await screen.findByText(t('media.status.submission_uncertain'))).toBeTruthy();
    expect(screen.getByText(t('media.detail.confirmingNote'))).toBeTruthy();
    // The internal code and the failure framing stay hidden.
    expect(screen.queryByText('SUBMISSION_UNCERTAIN')).toBeNull();
    // Cancel is offered (the abandon path) with the plain provider warning.
    expect(screen.getByText(t('media.detail.cancelProviderNote'))).toBeTruthy();
    expect(screen.getByRole('button', { name: t('common.cancel') })).toBeTruthy();
  });

  it('shows the provider-reported progress percentage while processing', async () => {
    mockFetch.mockResolvedValue(jobOk(job({
      kind: 'video', status: 'processing', progressPercent: 42, progressStage: 'generating',
      startedAt: '2026-09-28T10:01:00Z',
    })));
    render(<MediaJobDetail jobId="job-1" />);

    expect(await screen.findByText(t('media.detail.progressHeading'))).toBeTruthy();
    expect(screen.getByText(t('media.detail.progressPercent', { percent: 42 }))).toBeTruthy();
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
  });

  it('shows the recorded stage — never an invented percentage — when the provider reported none', async () => {
    mockFetch.mockResolvedValue(jobOk(job({
      kind: 'video', status: 'processing', progressPercent: null, progressStage: 'delivering',
      startedAt: '2026-09-28T10:01:00Z',
    })));
    render(<MediaJobDetail jobId="job-1" />);

    expect(await screen.findByText(t('media.detail.progressDelivering'))).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/%/)).toBeNull();
  });

  it('shows the generating stage while processing with no stage recorded yet', async () => {
    mockFetch.mockResolvedValue(jobOk(job({
      status: 'processing', progressPercent: null, progressStage: null,
      startedAt: '2026-09-28T10:01:00Z',
    })));
    render(<MediaJobDetail jobId="job-1" />);

    expect(await screen.findByText(t('media.detail.progressGenerating'))).toBeTruthy();
  });

  it('shows the queued state in the progress section and no progress section once settled', async () => {
    mockFetch.mockResolvedValue(jobOk(job({ status: 'queued' })));
    render(<MediaJobDetail jobId="job-1" />);
    expect(await screen.findByText(t('media.detail.progressQueued'))).toBeTruthy();
    cleanup();

    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce(jobOk(job({ status: 'completed', progressPercent: 100 })))
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://storage.example/signed.png', expiresIn: 300 }),
      });
    render(<MediaJobDetail jobId="job-1" />);
    await waitFor(() => expect(screen.getByText(t('media.status.completed'))).toBeTruthy());
    expect(screen.queryByText(t('media.detail.progressHeading'))).toBeNull();
  });

  it('warns on the cancel section of a processing job that provider processing may continue', async () => {
    mockFetch.mockResolvedValue(jobOk(job({ status: 'processing' })));
    render(<MediaJobDetail jobId="job-1" />);
    expect(await screen.findByText(t('media.detail.cancelProviderNote'))).toBeTruthy();
  });

  it('shows the screening panel with its limitation note for a held job', async () => {
    mockFetch.mockResolvedValue(
      jobOk(
        job({
          status: 'held',
          screeningOutcome: 'MEDIA_SCREENING_HELD',
          screeningBand: 'review',
          screeningScore: 0.954,
          finishedAt: '2026-09-28T10:02:00Z',
        })
      )
    );
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() =>
      expect(screen.getByText(t('media.detail.screeningHeading'))).toBeTruthy()
    );
    expect(screen.getByText(t('media.detail.screeningHeld'))).toBeTruthy();
    expect(screen.getByText(t('media.detail.screeningNote'))).toBeTruthy();
    expect(screen.getByText(t('media.status.held'))).toBeTruthy();
    // A held job is not cancellable and has no result to fetch.
    expect(screen.queryByText(t('media.detail.cancelHeading'))).toBeNull();
    const urls = mockFetch.mock.calls.map(([url]) => url as string);
    expect(urls.some((u) => u.endsWith('/result'))).toBe(false);
  });

  it('does not display a screening pass as a safety certification', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jobOk(
          job({
            status: 'completed',
            screeningOutcome: 'MEDIA_SCREENING_PASSED',
            screeningBand: 'pass',
            screeningScore: 0.001,
            resultPath: 'org/job-1.png',
          })
        )
      )
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://storage.example/signed.png', expiresIn: 300 }),
      });
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() =>
      expect(screen.getByText(t('media.status.completed'))).toBeTruthy()
    );
    expect(screen.queryByText(t('media.detail.screeningHeading'))).toBeNull();
  });

  it('shows the failure code and message when the job died', async () => {
    mockFetch.mockResolvedValue(
      jobOk(
        job({
          status: 'dead_lettered',
          errorCode: 'COMFYUI_ERROR',
          errorReason: 'The queue rejected the prompt',
        })
      )
    );
    render(<MediaJobDetail jobId="job-1" />);

    await waitFor(() => expect(screen.getByText('COMFYUI_ERROR')).toBeTruthy());
    expect(screen.getByText('The queue rejected the prompt')).toBeTruthy();
    expect(screen.getByText(t('media.status.dead_lettered'))).toBeTruthy();
  });
});

import { render } from '../../../tests/support/render-spanish';
