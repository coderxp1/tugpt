'use client';

/**
 * A platform video-generation job inside a conversation.
 *
 * A generate_video call only SUBMITS the job; generation finishes later in
 * the media pipeline. The stored tool line carries the job id, and this card
 * follows the job through the existing media API — the same org-scoped read
 * and signed-URL endpoints the Media pages use — so what the customer sees
 * is the job's real state: queued, generating, failed with its typed code,
 * or ready with an inline preview. Progress is shown only as the job
 * record carries it: the provider-reported percentage when one was
 * persisted, otherwise the recorded stage — a percentage is never
 * invented. Nothing is cached in the conversation: the card shows the
 * status the API reports, polling while the job is non-terminal and
 * stopping when it settles.
 */

/** m:ss for the verified duration on the completed card. */
function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

import { useEffect, useState } from 'react';
import { useT } from '@/i18n/provider';
import { mediaApiErrorText } from '@/lib/media-api/error-text';
import type { MediaJobResultResponse } from '@/lib/media-api/types';
import { useMediaJob } from '../media/useMediaJob';
import { ToolState, type ToolRunState } from './ToolState';
import s from './chat.module.css';

const URL_REFRESH_SAFETY_MARGIN_S = 30;

/**
 * The statuses the cancel RPC accepts (cancel_media_job, extended by
 * 20261129000017): a queued job's queue message is deleted so it is
 * never claimed; a processing job is observed cancelled by the worker,
 * which interrupts its own prompt and never completes or delivers it;
 * a submission_uncertain job is the customer-side abandon resolution.
 * Terminal statuses are not cancellable and offer no control.
 */
const CANCELLABLE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'processing',
  'submission_uncertain',
]);

export function VideoJobCard({ jobId }: { jobId: string }) {
  const t = useT();
  const { job, loading, error, networkFailed, retry } = useMediaJob(jobId);

  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  // Cancellation goes through the same org-scoped cancel route the
  // Media pages use: the server resolves the tenant from the session
  // and the RPC re-checks membership, so a card can only ever cancel a
  // job its organization owns. The card does not settle itself on the
  // POST response — it refetches, and the job record (now the terminal
  // 'cancelled') is the truth the card renders; polling stops on that
  // terminal arrival and the result effect never fires for it. A
  // failed cancel changes nothing: the error is shown and the job
  // keeps polling in its real state.
  const cancelJob = async () => {
    if (!job || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await fetch(`/api/v1/media/jobs/${job.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tugpt-csrf': '1' },
        body: '{}',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => undefined);
        setCancelError(mediaApiErrorText(t, data));
        return;
      }
      retry();
    } catch {
      setCancelError(t('chat.video.cancelFailed'));
    } finally {
      setCancelling(false);
    }
  };

  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [resultError, setResultError] = useState<string | null>(null);
  const [resultKey, setResultKey] = useState(0);

  // Signed URL for the finished video, refreshed before it expires — the
  // same discipline as the media detail page.
  useEffect(() => {
    if (job?.status !== 'completed') return;
    let cancelled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const fetchUrl = async () => {
      try {
        const res = await fetch(`/api/v1/media/jobs/${job.id}/result`);
        if (cancelled) return;
        if (!res.ok) {
          const data = await res.json().catch(() => undefined);
          setResultError(mediaApiErrorText(t, data));
          return;
        }
        const data = (await res.json()) as MediaJobResultResponse;
        if (cancelled) return;
        setResultUrl(data.url);
        setResultError(null);
        refreshTimer = setTimeout(fetchUrl, Math.max(0, (data.expiresIn - URL_REFRESH_SAFETY_MARGIN_S) * 1000));
      } catch {
        if (!cancelled) setResultError(t('chat.video.resultFailed'));
      }
    };
    fetchUrl();
    return () => {
      cancelled = true;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
    };
  }, [job?.status, job?.id, resultKey, t]);

  const title = t('chat.video.title');
  const failed = job?.status === 'dead_lettered';
  const pill: ToolRunState = !job
    ? 'running'
    : job.status === 'completed'
      ? 'completed'
      : failed
        ? 'failed'
        : job.status === 'cancelled' || job.status === 'skipped' || job.status === 'held'
          ? 'not_run'
          : 'running';

  return (
    <section
      className={`${s.toolBlock} ${s.videoBlock} ${failed ? s.toolBlockFail : ''}`}
      data-tool-state={failed ? 'failed' : job?.status === 'completed' ? 'completed' : 'running'}
      data-video-state={job?.status ?? 'loading'}
      aria-label={t('chat.result.aria', { name: title })}
    >
      <p className={s.toolBlockHead}>
        <ToolState state={pill} /> <strong>{title}</strong>
      </p>
      {job && <p className={s.videoPrompt}>{job.prompt}</p>}
      {!job && (error || networkFailed) ? (
        <>
          <p className={s.toolBlockFix}>{networkFailed ? t('chat.video.loadFailed') : mediaApiErrorText(t, error)}</p>
          <button type="button" className={s.videoRetry} onClick={retry}>{t('chat.video.retry')}</button>
        </>
      ) : !job ? (
        <p>{loading ? t('chat.video.loading') : t('chat.video.loadFailed')}</p>
      ) : job.status === 'queued' ? (
        <p>{t('chat.video.queued')}</p>
      ) : job.status === 'processing' ? (
        <p>
          {job.progressPercent != null ? (
            // A percentage is shown ONLY when the provider reported one.
            t('chat.video.processingPercent', { percent: job.progressPercent })
          ) : (
            // No provider figure: the meaningful stage plus an animated
            // indicator — never an invented percentage.
            <>
              <span className={s.videoSpinner} data-video-spinner aria-hidden="true" />
              {job.progressStage === 'delivering'
                ? t('chat.video.delivering')
                : t('chat.video.processing')}
            </>
          )}
        </p>
      ) : job.status === 'submission_uncertain' ? (
        <p>
          <span className={s.videoSpinner} data-video-spinner aria-hidden="true" />
          {t('chat.video.confirming')}
        </p>
      ) : job.status === 'completed' ? (
        resultUrl ? (
          <>
            <video className={s.videoFrame} controls src={resultUrl} preload="metadata" />
            {job.resultMetadata?.durationSeconds != null
              && job.resultMetadata?.width != null && job.resultMetadata?.height != null && (
              <p>{t('chat.video.metaLine', {
                duration: formatDuration(job.resultMetadata.durationSeconds),
                width: job.resultMetadata.width,
                height: job.resultMetadata.height,
              })}</p>
            )}
            <a className={s.mediaDownload} href={resultUrl} download>{t('chat.video.download')}</a>
          </>
        ) : resultError ? (
          <>
            <p className={s.toolBlockFix}>{resultError}</p>
            <button
              type="button"
              className={s.videoRetry}
              onClick={() => { setResultError(null); setResultKey((k) => k + 1); }}
            >
              {t('chat.video.retry')}
            </button>
          </>
        ) : (
          <p>{t('chat.video.ready')}</p>
        )
      ) : job.status === 'dead_lettered' ? (
        <>
          <p className={s.toolBlockFix}>{t('chat.video.failed')}</p>
          {job.errorCode && (
            <details>
              <summary>{t('chat.result.details')}</summary>
              <dl>
                <dt>{t('chat.result.code')}</dt>
                <dd><code lang="en">{job.errorCode}</code></dd>
              </dl>
            </details>
          )}
        </>
      ) : job.status === 'cancelled' ? (
        <p>{t('chat.video.cancelled')}</p>
      ) : job.status === 'held' ? (
        <p>{t('chat.video.held')}</p>
      ) : (
        <p>{t('chat.video.skipped')}</p>
      )}
      {job && CANCELLABLE_STATUSES.has(job.status) && (
        <>
          {(job.status === 'processing' || job.status === 'submission_uncertain') && (
            <p>{t('chat.video.cancelProviderNote')}</p>
          )}
          {cancelError && <p className={s.toolBlockFix}>{cancelError}</p>}
          <button
            type="button"
            className={s.videoRetry}
            onClick={() => void cancelJob()}
            disabled={cancelling}
          >
            {cancelling ? t('chat.video.cancelling') : t('chat.video.cancel')}
          </button>
        </>
      )}
    </section>
  );
}
