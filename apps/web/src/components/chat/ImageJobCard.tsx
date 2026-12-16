'use client';

/**
 * A platform image-generation job inside a conversation.
 *
 * A generate_image call only SUBMITS the job; generation finishes later in
 * the media pipeline. The stored tool line carries the job id with its kind
 * (" (image job <uuid>)", parsed by parseStoredToolResult into imageJobId),
 * and this card follows the job through the existing media API — the same
 * org-scoped read and signed-URL endpoints the Media pages use — so what
 * the customer sees is the job's real state: queued, generating, failed
 * with its typed code, held for screening review, or ready with the image
 * rendered inline and a download action. This mirrors VideoJobCard exactly,
 * keyed on the image kind. Progress is shown only as the job record carries
 * it: the reported percentage when one was persisted, otherwise the
 * recorded stage — a percentage is never invented. A held job is a display
 * state only: the card says it is held for review after automated screening
 * and never invents a screening verdict, score or outcome beyond what the
 * job record states. Nothing is cached in the conversation: the card shows
 * the status the API reports, polling while the job is non-terminal and
 * stopping when it settles.
 */

import { useEffect, useState } from 'react';
import { useT } from '@/i18n/provider';
import { mediaApiErrorText } from '@/lib/media-api/error-text';
import type { MediaJobResultResponse } from '@/lib/media-api/types';
import { useMediaJob } from '../media/useMediaJob';
import { ToolState, type ToolRunState } from './ToolState';
import s from './chat.module.css';

const URL_REFRESH_SAFETY_MARGIN_S = 30;

export function ImageJobCard({ jobId }: { jobId: string }) {
  const t = useT();
  const { job, loading, error, networkFailed, retry } = useMediaJob(jobId);

  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [resultError, setResultError] = useState<string | null>(null);
  const [resultKey, setResultKey] = useState(0);

  // Signed URL for the finished image, refreshed before it expires — the
  // same discipline as the video card and the media detail page.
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
        if (!cancelled) setResultError(t('chat.image.resultFailed'));
      }
    };
    fetchUrl();
    return () => {
      cancelled = true;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
    };
  }, [job?.status, job?.id, resultKey, t]);

  const title = t('chat.image.title');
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
      data-image-state={job?.status ?? 'loading'}
      aria-label={t('chat.result.aria', { name: title })}
    >
      <p className={s.toolBlockHead}>
        <ToolState state={pill} /> <strong>{title}</strong>
      </p>
      {job && <p className={s.videoPrompt}>{job.prompt}</p>}
      {!job && (error || networkFailed) ? (
        <>
          <p className={s.toolBlockFix}>{networkFailed ? t('chat.image.loadFailed') : mediaApiErrorText(t, error)}</p>
          <button type="button" className={s.videoRetry} onClick={retry}>{t('chat.image.retry')}</button>
        </>
      ) : !job ? (
        <p>{loading ? t('chat.image.loading') : t('chat.image.loadFailed')}</p>
      ) : job.status === 'queued' ? (
        <p>{t('chat.image.queued')}</p>
      ) : job.status === 'processing' ? (
        <p>
          {job.progressPercent != null ? (
            // A percentage is shown ONLY when one was reported for the job.
            t('chat.image.processingPercent', { percent: job.progressPercent })
          ) : (
            // No reported figure: the meaningful stage plus an animated
            // indicator — never an invented percentage.
            <>
              <span className={s.videoSpinner} data-image-spinner aria-hidden="true" />
              {job.progressStage === 'delivering'
                ? t('chat.image.delivering')
                : t('chat.image.processing')}
            </>
          )}
        </p>
      ) : job.status === 'submission_uncertain' ? (
        <p>
          <span className={s.videoSpinner} data-image-spinner aria-hidden="true" />
          {t('chat.image.confirming')}
        </p>
      ) : job.status === 'completed' ? (
        resultUrl ? (
          <>
            {/* next/image is wrong for a short-lived signed URL to private
                storage, exactly as on the media detail page. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              className={s.imageFrame}
              src={resultUrl}
              alt={job.prompt}
              onError={() => { setResultUrl(null); setResultError(t('chat.image.resultFailed')); }}
            />
            {job.resultMetadata?.width != null && job.resultMetadata?.height != null && (
              <p>{t('chat.image.metaLine', {
                width: job.resultMetadata.width,
                height: job.resultMetadata.height,
              })}</p>
            )}
            <a className={s.mediaDownload} href={resultUrl} download>{t('chat.image.download')}</a>
          </>
        ) : resultError ? (
          <>
            <p className={s.toolBlockFix}>{resultError}</p>
            <button
              type="button"
              className={s.videoRetry}
              onClick={() => { setResultError(null); setResultKey((k) => k + 1); }}
            >
              {t('chat.image.retry')}
            </button>
          </>
        ) : (
          <p>{t('chat.image.ready')}</p>
        )
      ) : job.status === 'dead_lettered' ? (
        <>
          <p className={s.toolBlockFix}>{t('chat.image.failed')}</p>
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
        <p>{t('chat.image.cancelled')}</p>
      ) : job.status === 'held' ? (
        // Held for screening review: a display state only. No verdict,
        // score or outcome is shown — the job record's screening fields
        // are not a result, and screening stays off unless an organization
        // enables it.
        <p>{t('chat.image.held')}</p>
      ) : (
        <p>{t('chat.image.skipped')}</p>
      )}
    </section>
  );
}
