'use client';

// Stage 5A: Draft revision history component
// Lists all revisions for a draft, ordered by version descending.
// The current revision is highlighted.

import { useState, useEffect } from 'react';
import type { Revision, ApiError } from '@/lib/draft-api/types';
import { apiErrorText } from '@/lib/draft-api/error-text';
import { formatDateTime } from '@/i18n';
import { useT } from '@/i18n/provider';

interface DraftRevisionHistoryProps {
  draftId: string;
  currentVersion: number;
}

export function DraftRevisionHistory({ draftId, currentVersion }: DraftRevisionHistoryProps) {
  const t = useT();
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchRevisions = async () => {
      try {
        const res = await fetch(`/api/v1/drafts/${draftId}/revisions`);
        if (!res.ok) {
          const data: ApiError = await res.json();
          setError(apiErrorText(t, data));
          return;
        }
        const data = await res.json();
        setRevisions(data.revisions || []);
      } catch {
        setError(t('drafts.revisions.loadFailed'));
      } finally {
        setLoading(false);
      }
    };

    fetchRevisions();
  }, [draftId, t]);

  if (loading) {
    return (
      <div className="mb-6">
        <h2 className="font-display mb-2 text-lg font-semibold text-ink">
          {t('drafts.revisions.heading')}
        </h2>
        <p className="text-sm text-muted">{t('common.loading')}</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="mb-6">
        <h2 className="font-display mb-2 text-lg font-semibold text-ink">
          {t('drafts.revisions.heading')}
        </h2>
        <p className="text-sm text-danger">{error}</p>
      </div>
    );
  }

  if (revisions.length === 0) {
    return null;
  }

  return (
    <div className="mb-6">
      <h2 className="font-display mb-3 text-lg font-semibold text-ink">
        {t('drafts.revisions.heading')}
      </h2>
      <div className="space-y-2">
        {revisions.map((rev) => (
          <div
            key={rev.id}
            className={`rounded-card border p-3 ${
              rev.version === currentVersion
                ? 'border-ink bg-signal-wash'
                : 'border-line-card bg-surface-tint'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-secondary">
                {t('drafts.revisions.version', { version: rev.version })}
                {rev.version === currentVersion && (
                  <span className="ml-2 text-xs font-medium text-ink">
                    {t('drafts.revisions.current')}
                  </span>
                )}
              </span>
              <span className="text-xs text-faint">
                {rev.created_by_type === 'user'
                  ? t('drafts.revisions.byUser')
                  : t('drafts.revisions.byAi')}
              </span>
            </div>
            <p className="mt-1 text-sm text-secondary">
              {rev.body.substring(0, 200)}
              {rev.body.length > 200 ? '...' : ''}
            </p>
            <p className="mt-1 text-xs text-faint">
              {formatDateTime(rev.created_at, t.locale)}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}