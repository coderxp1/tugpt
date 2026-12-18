'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '@/i18n/provider';
import type { WhatsAppAccount, WhatsAppConversation } from '@/lib/whatsapp-suite/contract';
import s from '@/components/connect/connect.module.css';
import w from './whatsapp.module.css';

/**
 * The shared WhatsApp inbox, mobile-first:
 * - a list view (account filter, search, unread and AI/human ownership
 *   indicators, name + last-message preview + time) and
 * - a dedicated conversation detail view: selecting a conversation
 *   opens its own view (on mobile the list is replaced, with a labelled
 *   Back control; on desktop list and detail sit side by side and the
 *   desktop behaviour is unchanged).
 *
 * NO SEND CONTROL THAT SENDS. Outbound WhatsApp is hard-disabled: the
 * composer explains that plainly instead of pretending, and a draft is
 * only ever text for a person to review.
 */
export function WhatsAppInbox({
  conversations,
  accounts = [],
  notice,
  onDraft,
}: {
  conversations: readonly WhatsAppConversation[];
  accounts?: readonly WhatsAppAccount[];
  /** One compact, truthful notice for the inbox (preview/dev state). */
  notice?: string;
  onDraft: (conversationId: string) => Promise<string>;
}) {
  const t = useT();
  const [selectedId, setSelectedId] = useState<string | null>(conversations[0]?.id ?? null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [accountId, setAccountId] = useState<string>('all');
  const [draft, setDraft] = useState<string | null>(null);
  const [draftFor, setDraftFor] = useState<string | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return conversations.filter((c) => {
      if (accountId !== 'all' && c.accountId !== accountId) return false;
      if (!q) return true;
      return c.contactName.toLowerCase().includes(q) || c.messages.some((m) => m.body.toLowerCase().includes(q));
    });
  }, [conversations, query, accountId]);

  const selected = useMemo(
    () => conversations.find((c) => c.id === selectedId) ?? null,
    [conversations, selectedId],
  );

  useEffect(() => {
    if (detailOpen) detailHeadingRef.current?.focus();
  }, [detailOpen, selectedId]);

  if (conversations.length === 0) {
    return (
      <div>
        {notice && <p className={w.inboxNotice} role="status" data-testid="wa-inbox-notice">{notice}</p>}
        <p className={s.emptyUsage} data-testid="wa-inbox-empty">{t('wa.inbox.empty')}</p>
      </div>
    );
  }

  const authorLabel = (a: string) =>
    a === 'customer' ? t('wa.inbox.fromCustomer') : a === 'team' ? t('wa.inbox.fromTeam') : t('wa.inbox.fromAgent');
  const timeOf = (c: WhatsAppConversation) => c.messages.at(-1)?.at.slice(11, 16) ?? '';

  const openConversation = (id: string) => {
    setSelectedId(id);
    setDetailOpen(true);
    setDraft(null);
    setDraftFor(null);
  };

  return (
    <div>
      {notice && <p className={w.inboxNotice} role="status" data-testid="wa-inbox-notice">{notice}</p>}
      <div className={`${w.inboxGrid} ${detailOpen ? w.inboxDetailOpen : ''}`} data-testid="wa-inbox">
        <div className={w.inboxListPane}>
          <div className={w.inboxToolbar}>
            <label className={w.toolbarField}>
              {t('wa.inbox.account')}
              <select
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
                aria-label={t('wa.inbox.account')}
                data-testid="wa-inbox-account-filter"
              >
                <option value="all">{t('wa.inbox.account.all')}</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.label} · {a.phoneNumber}</option>)}
              </select>
            </label>
            <label className={w.toolbarField}>
              {t('wa.inbox.search')}
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('wa.inbox.search.ph')}
                aria-label={t('wa.inbox.search')}
                data-testid="wa-inbox-search"
              />
            </label>
          </div>
          {visible.length === 0 ? (
            <p className={s.muted} data-testid="wa-inbox-no-results">{t('wa.inbox.noResults')}</p>
          ) : (
            <nav aria-label={t('wa.inbox.listLabel')}>
              <ul className={w.convList}>
                {visible.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      aria-current={c.id === selectedId && detailOpen ? 'true' : undefined}
                      data-testid={`wa-conv-${c.id}`}
                      onClick={() => openConversation(c.id)}
                    >
                      <span className={w.convHead}>
                        <span className={w.convName}>{c.contactName}</span>
                        <span className={w.convTime}>{timeOf(c)}</span>
                      </span>
                      <span className={w.convPreview}>{c.messages.at(-1)?.body ?? ''}</span>
                      <span className={w.convMeta}>
                        <span
                          className={w.ownerChip}
                          data-testid={`wa-owner-${c.id}`}
                          data-owner={c.humanTakeover ? 'human' : 'agent'}
                        >
                          {c.humanTakeover ? t('wa.inbox.owner.human') : t('wa.inbox.owner.agent')}
                        </span>
                        {c.unreadCount > 0 && (
                          <span className={w.unreadBadge} data-testid={`wa-unread-${c.id}`} aria-label={t('wa.inbox.unread', { count: c.unreadCount })}>
                            {c.unreadCount}
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
        {selected ? (
          <section className={w.inboxDetailPane} aria-labelledby="wa-detail-h" data-testid="wa-conversation-detail" data-detail-open={detailOpen ? 'true' : 'false'}>
            <button
              type="button"
              className={`${s.secondary} ${w.backButton}`}
              onClick={() => setDetailOpen(false)}
              aria-label={t('wa.inbox.back')}
              data-testid="wa-inbox-back"
            >
              ← {t('wa.inbox.back')}
            </button>
            <h3 id="wa-detail-h" className={w.detailTitle} tabIndex={-1} ref={detailHeadingRef}>{selected.contactName}</h3>
            <div className={w.thread} data-testid="wa-thread">
              {selected.messages.map((m) => (
                <div
                  key={m.id}
                  className={`${w.bubble} ${m.author === 'customer' ? w.bubbleCustomer : m.author === 'team' ? w.bubbleTeam : w.bubbleAgent}`}
                >
                  <small>{authorLabel(m.author)}</small>
                  <span>{m.body}</span>
                </div>
              ))}
            </div>
            {selected.humanTakeover && (
              <p className={s.notice} role="status" style={{ marginTop: 12 }}>{t('wa.inbox.takeover.active')}</p>
            )}
            <div className={w.composer}>
              <label htmlFor="wa-reply" className={w.fieldLabel}>{t('wa.inbox.composer.label')}</label>
              <textarea id="wa-reply" placeholder={t('wa.inbox.composer.ph')} />
              <div className={s.actionsRow}>
                <button type="button" className={s.primary} disabled aria-describedby="wa-send-note">
                  {t('wa.inbox.send')}
                </button>
                <button
                  type="button"
                  className={s.secondary}
                  onClick={async () => {
                    setDraft(await onDraft(selected.id));
                    setDraftFor(selected.id);
                  }}
                >
                  {t('wa.inbox.draft')}
                </button>
                <p className={s.muted} id="wa-send-note">{t('wa.inbox.sendDisabled')}</p>
              </div>
            </div>
            {draft && draftFor === selected.id && (
              <div className={w.draftBox} data-testid="wa-draft">
                <strong className={w.draftLabel}>{t('wa.inbox.draft.label')}</strong>
                <p>{draft}</p>
                <small>{t('wa.inbox.draft.help')}</small>
              </div>
            )}
          </section>
        ) : (
          <p className={s.muted}>{t('wa.inbox.select')}</p>
        )}
      </div>
    </div>
  );
}
