'use client';

import { useMemo, useState } from 'react';
import { useT } from '@/i18n/provider';
import type { MessageKey } from '@/i18n/types';
import type {
  ConnectSession,
  WhatsAppAccount,
  WhatsAppAccountConfig,
  WhatsAppSuiteState,
} from '@/lib/whatsapp-suite/contract';
import { DevWhatsAppGateway } from '@/lib/whatsapp-suite/dev-gateway';
import { roleLabel } from '@/lib/team/roles';
import s from '@/components/connect/connect.module.css';
import w from './whatsapp.module.css';
import { AccountConfig } from './AccountConfig';
import { WhatsAppInbox } from './WhatsAppInbox';
import { WhatsAppAnalytics } from './WhatsAppAnalytics';
import { QrMatrix } from './QrMatrix';

type Tab = 'accounts' | 'connect' | 'inbox' | 'analytics';

const STATUS_TONE: Record<WhatsAppAccount['status'], string> = {
  connected: s.ok,
  disconnected: s.off,
  connecting: s.idle,
};

type PermCell = 'yes' | 'no';
const PERM_ROWS: ReadonlyArray<{ key: MessageKey; owner: PermCell; admin: PermCell; others: PermCell }> = [
  { key: 'wa.perm.row.view', owner: 'yes', admin: 'yes', others: 'yes' },
  { key: 'wa.perm.row.reply', owner: 'yes', admin: 'yes', others: 'yes' },
  { key: 'wa.perm.row.config', owner: 'yes', admin: 'yes', others: 'no' },
  { key: 'wa.perm.row.connect', owner: 'yes', admin: 'yes', others: 'no' },
];

/** WhatsApp permissions in the organization's existing role shape
 *  (same table pattern as the team RolePermissions component). */
function WhatsAppPermissions({ role }: { role: string | null }) {
  const t = useT();
  const col = role === 'owner' ? 'owner' : role === 'admin' ? 'admin' : role ? 'others' : null;
  const head = (k: 'owner' | 'admin' | 'others', label: string) => (
    <th scope="col" aria-current={col === k ? 'true' : undefined} className={col === k ? s.permMine : undefined}>{label}</th>
  );
  return (
    <section className={s.card} aria-labelledby="wa-perm-h" data-testid="wa-permissions" style={{ marginTop: 16 }}>
      <h2 id="wa-perm-h">{t('wa.perm.title')}</h2>
      <p className={s.next}>{t('wa.perm.lead')}</p>
      {role && <p><span className={`${s.badge} ${s.ok}`}>{t('team.perm.yourRole', { role: roleLabel(role, t) })}</span></p>}
      <div className={s.tableWrap}>
        <table className={`${s.table} ${s.stack}`}>
          <thead>
            <tr>
              <th scope="col">{t('team.perm.colAction')}</th>
              {head('owner', t('team.perm.colOwner'))}
              {head('admin', t('team.perm.colAdmin'))}
              {head('others', t('team.perm.colOthers'))}
            </tr>
          </thead>
          <tbody>
            {PERM_ROWS.map((r) => (
              <tr key={r.key}>
                <th scope="row">{t(r.key)}</th>
                {(['owner', 'admin', 'others'] as const).map((k) => (
                  <td key={k} className={col === k ? s.permMine : undefined}>
                    <span aria-hidden="true">{r[k] === 'yes' ? '✓ ' : '— '}</span>
                    {t(r[k] === 'yes' ? 'team.perm.yes' : 'team.perm.no')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * The WhatsApp Business Suite. All data arrives through the
 * provider-adapter boundary (lib/whatsapp-suite); in preview mode the
 * client uses the development adapter for the interactive actions, so
 * every action stays behind the same boundary the real gateway adapter
 * will implement. Nothing here can send a WhatsApp message.
 */
export function WhatsAppSuite({ state, role }: { state: WhatsAppSuiteState; role: string | null }) {
  const t = useT();
  const [tab, setTab] = useState<Tab>('accounts');
  const [accounts, setAccounts] = useState<readonly WhatsAppAccount[]>(state.accounts);
  const [configFor, setConfigFor] = useState<string | null>(null);
  const [session, setSession] = useState<ConnectSession | null>(null);
  const gateway = useMemo(() => (state.mode === 'preview' ? new DevWhatsAppGateway() : null), [state.mode]);

  const replace = (next: WhatsAppAccount) =>
    setAccounts((list) => list.map((a) => (a.id === next.id ? next : a)));

  const tabs: ReadonlyArray<{ id: Tab; key: MessageKey }> = [
    { id: 'accounts', key: 'wa.tab.accounts' },
    { id: 'connect', key: 'wa.tab.connect' },
    { id: 'inbox', key: 'wa.tab.inbox' },
    { id: 'analytics', key: 'wa.tab.analytics' },
  ];

  return (
    <div className={s.page} data-testid="wa-suite">
      <header className={s.head}>
        <p className={s.eyebrow}>{t('wa.eyebrow')}</p>
        <h1>{t('wa.title')}</h1>
        <p>{t('wa.lead')}</p>
      </header>

      {/* On the inbox tab the repeated development notices above are
          consolidated into ONE compact notice inside the inbox itself
          (see WhatsAppInbox `notice`), so the mobile inbox is not a
          stack of warnings. Other tabs keep the full notices. The QR
          connect risk disclosure is separate and always stays intact. */}
      {tab !== 'inbox' && (
        <>
          <p style={{ margin: '0 0 16px' }}>
            <span className={`${s.badge} ${s.idle}`}>{t('wa.status.inDevelopment')}</span>
          </p>
          <div className={`${s.banner} ${w.bannerIdle}`}>
            <div>
              <strong>{t('wa.status.inDevelopment')}</strong>
              <p>{t('wa.status.inDevelopment.body')}</p>
            </div>
          </div>
          {state.mode === 'preview' && (
            <div className={s.gap} style={{ margin: '0 0 16px', maxWidth: 880 }} data-testid="wa-dev-banner">
              <strong>{t('wa.devBanner.title')}</strong>
              <span>{t('wa.devBanner.body')}</span>
            </div>
          )}
        </>
      )}

      <div className={w.tabs} role="tablist" aria-label={t('wa.title')}>
        {tabs.map((tb) => (
          <button
            key={tb.id}
            type="button"
            role="tab"
            aria-selected={tab === tb.id}
            data-testid={`wa-tab-${tb.id}`}
            onClick={() => setTab(tb.id)}
          >
            {t(tb.key)}
          </button>
        ))}
      </div>

      {tab === 'accounts' && (
        <section aria-labelledby="wa-accounts-h">
          <h2 id="wa-accounts-h" className={w.sectionTitle} style={{ margin: '0 0 6px' }}>{t('wa.accounts.title')}</h2>
          <p className={s.lead} style={{ marginBottom: 14 }}>{t('wa.accounts.lead')}</p>
          {accounts.length === 0 ? (
            <p className={s.emptyUsage} data-testid="wa-accounts-empty">{t('wa.accounts.empty')}</p>
          ) : (
            <ul className={w.accountList}>
              {accounts.map((a) => (
                <li key={a.id} className={s.mpCard} data-testid={`wa-account-${a.id}`}>
                  <div className={w.accountHead}>
                    <p className={s.mpName}>{a.label} · {a.phoneNumber}</p>
                    <span className={`${s.badge} ${STATUS_TONE[a.status]}`}>{t(`wa.accounts.status.${a.status}`)}</span>
                  </div>
                  <div className={s.actionsRow}>
                    <button type="button" className={s.secondary} onClick={() => setConfigFor(configFor === a.id ? null : a.id)}>
                      {t('wa.accounts.configure')}
                    </button>
                    {a.status === 'disconnected' ? (
                      <button
                        type="button"
                        className={s.secondary}
                        disabled={!gateway}
                        onClick={async () => gateway && replace(await gateway.reconnect(a.id))}
                      >
                        {t('wa.accounts.reconnect')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={s.danger}
                        disabled={!gateway}
                        onClick={async () => gateway && replace(await gateway.disconnect(a.id))}
                      >
                        {t('wa.accounts.disconnect')}
                      </button>
                    )}
                  </div>
                  {configFor === a.id && (
                    <AccountConfig
                      account={a}
                      options={state.options}
                      onSave={async (id, config: WhatsAppAccountConfig) => {
                        if (gateway) replace(await gateway.saveConfig(id, config));
                        else replace({ ...a, config });
                      }}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          <div style={{ marginTop: 14 }}>
            <button type="button" className={s.primary} onClick={() => setTab('connect')}>{t('wa.accounts.addNumber')}</button>
          </div>
          <WhatsAppPermissions role={role} />
        </section>
      )}

      {tab === 'connect' && (
        <section aria-labelledby="wa-connect-h" className={s.card} style={{ maxWidth: 880 }}>
          <h2 id="wa-connect-h">{t('wa.connect.title')}</h2>
          <p className={s.lead}>{t('wa.connect.lead')}</p>
          <ol className={s.steps}>
            <li>{t('wa.connect.step1')}</li>
            <li>{t('wa.connect.step2')}</li>
            <li>{t('wa.connect.step3')}</li>
          </ol>
          <div className={w.qrBox}>
            {session ? (
              <div className={w.qrFrame} data-testid="wa-qr-frame">
                <QrMatrix payload={session.qrPayload} label={t('wa.connect.qrAlt')} />
                <p className={s.muted} role="status">{t('wa.connect.statusWaiting')}</p>
                <p className={s.muted}>{t('wa.connect.qrCaption')}</p>
                <button
                  type="button"
                  className={s.secondary}
                  onClick={async () => gateway && setSession(await gateway.startConnect())}
                >
                  {t('wa.connect.refresh')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className={s.primary}
                disabled={!gateway}
                onClick={async () => gateway && setSession(await gateway.startConnect())}
              >
                {t('wa.connect.start')}
              </button>
            )}
          </div>
          <div className={s.gap} data-testid="wa-risk">
            <strong>{t('wa.connect.risk.title')}</strong>
            <span>{t('wa.connect.risk.body')}</span>
          </div>
        </section>
      )}

      {tab === 'inbox' && (
        <section aria-labelledby="wa-inbox-h">
          <h2 id="wa-inbox-h" className={w.sectionTitle} style={{ margin: '0 0 6px' }}>{t('wa.inbox.title')}</h2>
          <p className={s.lead} style={{ marginBottom: 14 }}>{t('wa.inbox.lead')}</p>
          <WhatsAppInbox
            conversations={state.conversations}
            accounts={accounts}
            notice={state.mode === 'preview' ? t('wa.inbox.notice') : t('wa.status.inDevelopment.body')}
            onDraft={async (id) => (gateway ? gateway.requestDraft(id) : '')}
          />
        </section>
      )}

      {tab === 'analytics' && <WhatsAppAnalytics />}
    </div>
  );
}
