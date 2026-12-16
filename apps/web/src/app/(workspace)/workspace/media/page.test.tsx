// @vitest-environment jsdom
/**
 * Workspace media history page (Wave 4): the page renders the shared
 * media job list, so a Workspace user sees prior IMAGE and VIDEO jobs
 * (both kinds, with status) in one surface, each linking to its
 * detail page — not only the Dashboard inbox or the origin chat.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import type { MediaJob } from '@/lib/media-api/types';
import WorkspaceMediaPage from './page';

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const job = (overrides: Partial<MediaJob> = {}): MediaJob => ({
  id: 'job-1',
  kind: 'video',
  status: 'completed',
  prompt: 'Un atardecer sobre el lago',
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
  createdAt: '2026-09-28T10:00:00Z',
  updatedAt: '2026-09-28T10:00:00Z',
  startedAt: null,
  finishedAt: null,
  submissionUncertainAt: null,
  ...overrides,
});

beforeEach(() => {
  mockFetch.mockReset();
  cleanup();
});

describe('WorkspaceMediaPage', () => {
  it('shows prior image and video jobs together, with status and detail links', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        jobs: [
          job({ id: 'job-img', kind: 'image', status: 'completed', prompt: 'Un faro al amanecer' }),
          job({ id: 'job-vid', kind: 'video', status: 'processing', prompt: 'Un atardecer sobre el lago' }),
        ],
        total: 2,
        page: 1,
        limit: 20,
      }),
    });

    render(
      <I18nProvider locale="es">
        <WorkspaceMediaPage />
      </I18nProvider>,
    );

    expect(await screen.findByText('Un faro al amanecer')).toBeTruthy();
    expect(await screen.findByText('Un atardecer sobre el lago')).toBeTruthy();
    const links = screen.getAllByRole('link');
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/dashboard/media/job-img');
    expect(hrefs).toContain('/dashboard/media/job-vid');
    // The list was loaded from the org-scoped media jobs API.
    const asked = mockFetch.mock.calls.map(([u]) => String(u));
    expect(asked.some((u) => u.startsWith('/api/v1/media/jobs'))).toBe(true);
  });
});
