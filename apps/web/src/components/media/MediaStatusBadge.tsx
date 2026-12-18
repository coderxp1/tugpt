import { useT } from '@/i18n/provider';
import type { MediaJobStatus } from '@/lib/media-api/types';

/**
 * Status pill for a media job. Every status is a dictionary key — the
 * compiler proves all eight exist — never a capitalized database string.
 */
export function MediaStatusBadge({ status }: { status: MediaJobStatus }) {
  const t = useT();
  const styles: Record<MediaJobStatus, string> = {
    queued: 'bg-signal-wash text-warning',
    processing: 'bg-signal text-ink',
    completed: 'bg-success-wash text-success',
    skipped: 'bg-surface-tint text-secondary',
    cancelled: 'bg-line text-secondary',
    dead_lettered: 'bg-danger-wash text-danger',
    submission_uncertain: 'bg-warning-wash text-warning',
    held: 'bg-accent-soft text-ink',
  };
  return (
    <span className={`rounded-full px-2 py-1 text-xs font-medium ${styles[status]}`}>
      {t(`media.status.${status}`)}
    </span>
  );
}
