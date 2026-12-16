import type { Metadata } from 'next';
import s from '@/components/workspace/pages.module.css';
import { MediaJobList } from '@/components/media/MediaJobList';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Media · TuGPT Workspace' };

/**
 * Media history in the Workspace (Wave 4): the organization's image
 * AND video jobs in one list, from the same org-scoped list API the
 * Dashboard media inbox uses (GET /api/v1/media/jobs — both kinds,
 * newest first, status shown, each row linking to its detail page).
 * Before this page, the Workspace offered history for images only
 * (/workspace/images, creator-scoped); video jobs were reachable only
 * from the Dashboard or from the chat thread that produced them.
 * The list component itself renders the feature-unavailable state
 * when the media gate is off, so this page never shows a dead list.
 */
export default function WorkspaceMediaPage() {
  return (
    <div className={s.page}>
      <div className={s.inner}>
        <header className={s.head}>
          <p className={s.eyebrow}>Media</p>
          <h1>Your generated media</h1>
          <p>Every image and video generated for your organization, with its live status. Open any job for its progress, result and download.</p>
        </header>
        <MediaJobList />
      </div>
    </div>
  );
}
