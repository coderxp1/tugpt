'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useT } from '@/i18n/provider';
import type { Collection } from '@/lib/workspace-data/contracts';
import { hasArray, messageKeyFor, workspaceApi } from '@/lib/workspace/service';
import { WORKSPACE_LIBRARY } from '@/lib/workspace/routes';
import { Dialog } from '@/components/workspace/Dialog';
import { Icon } from '@/components/workspace/icons';
import { LoadingRows, ServiceNotice } from '@/components/workspace/states';
import { useLoad } from '@/components/workspace/useLoad';
import u from '@/components/workspace/ui.module.css';
import s from './chat.module.css';

/**
 * Knowledge for this chat: the Library collections linked to the open
 * conversation. The server already retrieves from exactly these collections
 * on a plain-chat turn (retrieveForThread, Q-11) and the client contract
 * already exposes list/link/unlink — this bar is the missing UI for it.
 *
 * Like ChatFiles, nothing renders while the linked list is loading or when
 * the collections API is unavailable, so a chat never shows a control that
 * cannot work. Linking and unlinking are confirmed by the API response
 * before the local list changes; a change applies from the next message
 * (the server reads the links per turn), which the dialog says plainly.
 */
export function ChatKnowledge({ threadId }: { threadId: string }) {
  const t = useT();
  const links = useLoad<{ collections: readonly Collection[] }>(
    `thread-collections:${threadId}`,
    () => workspaceApi().listThreadCollections(threadId),
    (v) => hasArray(v, 'collections'),
  );
  const [selecting, setSelecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (links.load.state !== 'ready') return null;
  const linked = links.load.value.collections;

  async function remove(col: Collection) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const r = await workspaceApi().unlinkCollection(threadId, col.id);
    setBusy(false);
    if (!r.ok) { setNotice(t(messageKeyFor(r))); return; }
    if (!(r.value && 'deleted' in r.value && r.value.deleted === true)) { setNotice(t('workspace.err.generic')); return; }
    links.update((v) => ({ collections: v.collections.filter((c) => c.id !== col.id) }));
    setNotice(t('workspace.agents.unlinked'));
  }

  return (
    <details className={s.chatFiles}>
      <summary>
        <Icon name="library" size={15} />
        {t('workspace.chat.knowledge')}
        <small>{linked.length === 0 ? t('workspace.chat.knowledgeNone') : linked.length === 1 ? t('workspace.chat.knowledgeLinkedOne') : t('workspace.chat.knowledgeLinkedMany', { count: linked.length })}</small>
      </summary>
      {linked.length > 0 && (
        <ul>
          {linked.map((col) => (
            <li key={col.id}>
              <Icon name="library" size={15} />
              <span className={s.fileName} title={col.name}>{col.name}</span>
              <button type="button" className={s.knowledgeRemove} disabled={busy} onClick={() => void remove(col)} aria-label={t('workspace.chat.knowledgeRemove', { name: col.name })}>
                <Icon name="close" size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={s.knowledgeFoot}>
        <button type="button" className={u.button} onClick={() => setSelecting(true)}>{t('workspace.chat.knowledgeSelect')}</button>
        <Link href={WORKSPACE_LIBRARY} prefetch={false}>{t('workspace.chat.knowledgeManage')}</Link>
      </div>
      {notice && <p role="status">{notice}</p>}
      {selecting && (
        <KnowledgeDialog
          threadId={threadId}
          linked={linked}
          onClose={() => setSelecting(false)}
          onLinked={(cols) => links.update(() => ({ collections: cols }))}
        />
      )}
    </details>
  );
}

function KnowledgeDialog({ threadId, linked, onClose, onLinked }: {
  threadId: string;
  linked: readonly Collection[];
  onClose(): void;
  onLinked(cols: readonly Collection[]): void;
}) {
  const t = useT();
  const options = useLoad<{ collections: readonly Collection[] }>(
    'chat-knowledge-options',
    () => workspaceApi().listCollections(),
    (v) => hasArray(v, 'collections'),
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const linkedIds = new Set(linked.map((c) => c.id));

  async function toggle(col: Collection, isLinked: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    const r = isLinked
      ? await workspaceApi().unlinkCollection(threadId, col.id)
      : await workspaceApi().linkCollection(threadId, col.id);
    setBusy(false);
    if (!r.ok) { setNotice(t(messageKeyFor(r))); return; }
    const confirmed = r.value && ('linked' in r.value ? r.value.linked === true : 'deleted' in r.value && r.value.deleted === true);
    if (!confirmed) { setNotice(t('workspace.err.generic')); return; }
    onLinked(isLinked ? linked.filter((c) => c.id !== col.id) : [...linked.filter((c) => c.id !== col.id), col]);
    setNotice(t(isLinked ? 'workspace.agents.unlinked' : 'workspace.agents.linked'));
  }

  return (
    <Dialog title={t('workspace.chat.knowledgeTitle')} description={t('workspace.chat.knowledgeBody')} onClose={onClose}>
      <div className={u.dialogBody}>
        {options.load.state === 'loading' && <LoadingRows label={t('workspace.lib.loading')} />}
        {options.load.state === 'error' && (
          <ServiceNotice problem={options.load.problem} failure={options.load.failure} feature={t('workspace.chat.knowledge')} onRetry={options.reload} />
        )}
        {options.load.state === 'ready' && options.load.value.collections.map((col) => (
          <label key={col.id} className={u.choice}>
            <input type="checkbox" checked={linkedIds.has(col.id)} disabled={busy} onChange={() => void toggle(col, linkedIds.has(col.id))} />
            <span>{col.name}</span>
          </label>
        ))}
        {options.load.state === 'ready' && options.load.value.collections.length === 0 && (
          <p>{t('workspace.lib.empty')} <Link href={WORKSPACE_LIBRARY} prefetch={false}>{t('workspace.chat.knowledgeManage')}</Link></p>
        )}
        {notice && <p role="status">{notice}</p>}
      </div>
    </Dialog>
  );
}
