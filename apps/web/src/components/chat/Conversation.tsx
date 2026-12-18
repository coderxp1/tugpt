'use client';

import { useT } from '@/i18n/provider';
import Link from 'next/link';
import { Fragment, type RefObject } from 'react';
import { ApprovalCard } from './ApprovalCard';
import { Markdown } from './Markdown';
import { ToolResult } from './ToolResult';
import { ToolState, type ToolRunState } from './ToolState';
import { ImageJobCard } from './ImageJobCard';
import { VideoJobCard } from './VideoJobCard';
import { Icon } from '@/components/workspace/icons';
import { splitAttachments } from '@/lib/workspace/attachments';
import { parseStoredToolResult, toolLabel, toolProblem } from '@/lib/connect-ui/chat-errors';
import type { PendingApproval } from '@/lib/chat/approval';
import type { Capability } from './MentionPicker';
import type { ApprovalItem, Live, Message, RunResult } from './types';
import s from './chat.module.css';

export interface ConversationProps {
  readonly messages: Message[];
  readonly approvals: ApprovalItem[];
  readonly live: Live;
  readonly busy: boolean;
  readonly canApprove: boolean;
  readonly logRef: RefObject<HTMLDivElement | null>;
  /** The apps this chat can use; names a saved tool call's app in its card when the row is still listed. */
  readonly capabilities?: readonly Capability[];
  onRun(approval: PendingApproval): Promise<RunResult>;
}

/** A user message: what was typed, and any attached text files as chips (their text went to the model). */
function UserText({ content, stopped }: { content: string; stopped: boolean }) {
  const t = useT();
  const { text, files } = splitAttachments(content);
  return (
    <>
      {files.length > 0 && <ul className={s.sentFiles} aria-label={t('workspace.files.attached')}>{files.map((f, i) => (
        <li key={`${f.name}:${i}`}><Icon name="file" size={14} /><span>{f.name}</span></li>
      ))}</ul>}
      {(text || files.length === 0) && <div className={s.text}>{text || (stopped ? t('chat.stoppedDot') : '')}</div>}
    </>
  );
}

/**
 * The catalogue row a saved tool message belongs to, when it is still listed. MCP tool
 * messages store no capability key (their tools are not in the built-in catalogue), so
 * they resolve to no row and the card names the app from the stored line itself.
 */
function capabilityFor(m: Message, capabilities: readonly Capability[]): Capability | null {
  if (!m.capabilityKey) return null;
  const rows = capabilities.filter((c) => c.capabilityKey === m.capabilityKey);
  if (rows.length <= 1) return rows[0] ?? null;
  const provider = parseStoredToolResult(m.content, m.status).provider;
  return rows.find((c) => c.providerName === provider) ?? rows[0];
}

/**
 * One saved tool message. A platform media submission carries its media job
 * id in the stored line, kind-aware; those render the job's card (video or
 * image), which follows the job (queued, generating, ready, held, failed)
 * instead of the generic result block. Live turns file the same stored row,
 * so both render the identical card.
 */
function ToolMessage({ m, capabilities }: { m: Message; capabilities: readonly Capability[] }) {
  const stored = parseStoredToolResult(m.content, m.status);
  if (stored.imageJobId) return <ImageJobCard jobId={stored.imageJobId} />;
  if (stored.videoJobId) return <VideoJobCard jobId={stored.videoJobId} />;
  return <ToolResult content={m.content} status={m.status} capabilityKey={m.capabilityKey} capability={capabilityFor(m, capabilities)} toolResult={m.toolResult ?? null} />;
}

/** One in-flight tool step of the live answer, in the same pill language as every saved tool card. */
function LiveToolRow({ tool }: { tool: NonNullable<Live>['tools'][number] }) {
  const t = useT();
  const state: ToolRunState = tool.ok === undefined ? 'running' : tool.ok ? 'completed' : 'failed';
  const problem = tool.ok === false ? toolProblem(tool.code) : null;
  return (
    <p className={`${s.toolLive} ${tool.ok === false ? s.toolLiveFail : ''}`}>
      <ToolState state={state} /> <span>{toolLabel(tool.tool, tool.provider)}</span>
      {problem && <span>· {problem.text}{problem.connect && <> <Link href="/dashboard/connect">{t('chat.openConnect')}</Link></>}</span>}
    </p>
  );
}

/** The message log of one chat: messages, tool steps, approval cards and the answer that is streaming. */
export function Conversation({ messages, approvals, live, busy, canApprove, logRef, capabilities = [], onRun }: ConversationProps) {
  const t = useT();
  const card = (it: ApprovalItem) => (
    <ApprovalCard key={`${it.approval.threadId}:${it.approval.callId}`} approval={it.approval} canApprove={canApprove} busy={busy} onRun={onRun} />
  );
  const placed = new Set(messages.map((m) => m.id));
  return (
    <div ref={logRef} className={s.log} role="log" aria-live="polite" aria-relevant="additions" aria-busy={busy}>
      {messages.length === 0 && approvals.length === 0 && !live && !busy && <p className={s.muted} role="status">{t('workspace.chat.emptyThread')}</p>}
      {messages.map((m) => <Fragment key={m.id}>{m.role === 'tool'
        ? <ToolMessage m={m} capabilities={capabilities} />
        : <article className={m.role === 'user' ? s.user : s.assistant} aria-label={m.role === 'user' ? t('chat.you') : 'TuGPT'}>
            {m.mentions.length > 0 && <div className={s.mentions}>{m.mentions.map((x) => {
              // A saved mention stores only keys; name the app for the reader when its catalogue
              // row is still listed (same wording as the composer's attached chips), else raw keys.
              const row = capabilities.find((c) => c.capabilityKey === x.capability && c.providerKey === x.provider);
              return <span key={x.capability + x.provider} className={s.chip}>{row ? `@${row.providerName} · ${row.description}` : `@${x.provider} ${x.capability}`}</span>;
            })}</div>}
            {m.role === 'assistant' && m.content ? <Markdown text={m.content} /> : <UserText content={m.content} stopped={m.status === 'stopped'} />}
            {m.citations && m.citations.length > 0 && <details><summary>{t('workspace.agent.sources')}</summary><ol>{m.citations.map((c) => <li key={`${c.documentId}:${c.ordinal}:${c.n}`} value={c.n}><strong>{c.title}</strong><p>{c.snippet}</p></li>)}</ol></details>}
            {m.knowledgeUnavailable && <p>{t('workspace.agent.knowledgeUnavailable')}</p>}
            {m.status !== 'complete' && <small className={s.status}>{m.status === 'stopped' ? t('chat.stopped') : t('chat.notCompleted')}</small>}
          </article>}
        {approvals.filter((a) => a.afterId === m.id).map(card)}</Fragment>)}
      {approvals.filter((a) => a.afterId === null || !placed.has(a.afterId)).map(card)}
      {live && (
        <article className={s.assistant} aria-label={t('chat.answering')}>
          {live.tools.map((tool, i) => <LiveToolRow key={i} tool={tool} />)}
          {live.text ? <Markdown text={live.text} /> : <div className={s.text}><span className={s.typing}>{t('chat.thinking')}</span></div>}
        </article>
      )}
    </div>
  );
}
