'use client';

import Link from 'next/link';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useT } from '@/i18n/provider';
import { Icon } from '@/components/workspace/icons';
import { useDismiss } from '@/components/workspace/useDismiss';
import { agentCatalogue, agentsApiAvailable } from '@/lib/workspace/agents';
import { createAgentsClient, type CustomAgent } from '@/lib/workspace/custom-agents';
import { WORKSPACE_AGENTS, WORKSPACE_HOME } from '@/lib/workspace/routes';
import s from './chat.module.css';

/**
 * Which agent answers. The built-in TuGPT Assistant is the chat itself; custom
 * agents come from the Agents API (contract C-1) and are the caller's own
 * authorized agents (own private + organization agents, decided server-side
 * by RLS). Selecting one starts a NEW chat with that agent: the existing
 * /workspace?agent=<id> flow resolves it through the API before any thread is
 * created, and a thread's agent never changes after creation. While the
 * operator kill switch is off, the menu says custom agents are unavailable
 * instead of listing agents that cannot run.
 */
export function AgentMenu({ disabled, label }: { readonly disabled: boolean; readonly label?: string }) {
  const t = useT();
  const { agents } = agentCatalogue();
  const customAgentsAvailable = agentsApiAvailable;
  const active = agents[0];
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState<readonly CustomAgent[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = useCallback((restore: boolean) => { setOpen(false); if (restore) button.current?.focus(); }, []);
  useDismiss(open, root, close);

  // Load the caller's custom agents the first time the menu opens. A failed
  // or malformed answer is reported as a load failure, never rendered.
  useEffect(() => {
    if (!open || !customAgentsAvailable || custom !== null || loadFailed) return;
    let live = true;
    void createAgentsClient().listAgents().then((r) => {
      if (!live) return;
      if (r.ok && r.value && Array.isArray(r.value.agents)) setCustom(r.value.agents);
      else setLoadFailed(true);
    });
    return () => { live = false; };
  }, [open, customAgentsAvailable, custom, loadFailed]);

  return (
    <div className={s.menuRoot} ref={root}>
      <button ref={button} type="button" className={s.tool} disabled={disabled} aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={t('workspace.agent.button', { agent: label ?? active.name })} onClick={() => setOpen((o) => !o)}>
        <Icon name="agents" size={16} /><span className={`${s.toolText} ${s.hideNarrow}`}>{label ?? active.name}</span>
      </button>
      {open && (
        <div id={id} className={`${s.popover} ${s.agentPanel}`} role="group" aria-label={t('workspace.agent.choose')}>
          {!label && <ul className={s.agentList}>
            {agents.map((a) => (
              <li key={a.id} className={s.agentRow} aria-current="true">
                <span className={s.agentAvatar} aria-hidden="true"><Icon name="sparkle" size={16} /></span>
                <span><strong>{a.name}</strong><small>{t('workspace.agent.builtInDesc')}</small></span>
                <span className={s.modelCheck}><Icon name="check" size={16} /></span>
              </li>
            ))}
          </ul>}
          {label && <p className={s.agentNote}>{label}</p>}
          {customAgentsAvailable && custom === null && !loadFailed && <p className={s.agentNote}>{t('workspace.agent.loading')}</p>}
          {customAgentsAvailable && loadFailed && <p className={s.agentNote}>{t('workspace.agent.customLoadFailed')}</p>}
          {customAgentsAvailable && custom !== null && custom.some((a) => !a.disabled) && (
            <ul className={s.agentList}>
              {custom.filter((a) => !a.disabled).map((a) => (
                <li key={a.id}>
                  <Link href={`${WORKSPACE_HOME}?agent=${encodeURIComponent(a.id)}`} prefetch={false} className={s.agentRow} onClick={() => setOpen(false)}>
                    <span className={s.agentAvatar} aria-hidden="true"><Icon name="agents" size={16} /></span>
                    <span><strong>{a.name}</strong><small>{a.description ?? t('workspace.agent.startsNewChat')}</small></span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {!customAgentsAvailable && <p className={s.agentNote}>{t('workspace.agent.customLater')}</p>}
          <Link href={WORKSPACE_AGENTS} prefetch={false} className={s.agentLink} onClick={() => setOpen(false)}>{t('workspace.agent.browse')}</Link>
        </div>
      )}
    </div>
  );
}
