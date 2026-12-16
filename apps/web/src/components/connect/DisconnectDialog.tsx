'use client';

import type { BackendGap, ConnectProvider } from '@/lib/connect-ui/contract';
import { ConfirmDialog } from './ConfirmDialog';
import { GapNote } from './GapNote';
import { useT } from '@/i18n/provider';

export interface DisconnectDialogProps {
  providerName: string;
  /**
   * Provider key, when known. Microsoft renders the extra explanation
   * that disconnect destroys only TuGPT's stored credentials (there is
   * no per-app revocation TuGPT can call at Microsoft — see the broker
   * revocation correction), so the customer is told how to withdraw
   * the grant at Microsoft separately.
   */
  provider?: ConnectProvider;
  /** Performs the disconnect; resolves to an error message or null. Absent = no backend route on this build. */
  onConfirm?: () => Promise<string | null>;
  gap?: BackendGap;
  onClose(): void;
  onDone?(): void;
}

/** Confirmation before revoking a provider connection. */
export function DisconnectDialog({ providerName, provider: providerKey, onConfirm, gap, onClose, onDone }: DisconnectDialogProps) {
  const t = useT();
  const provider = providerName;
  return (
    <ConfirmDialog
      title={t('connect.disconnect.title', { provider })}
      confirmLabel={t('connect.disconnect.confirm', { provider })}
      busyLabel={t('connect.disconnect.busy')}
      onConfirm={onConfirm}
      onClose={onClose}
      onDone={onDone}
      unavailable={gap
        ? <GapNote gap={gap}>{t('connect.disconnect.unavailable', { provider })}</GapNote>
        : <p>{t('connect.disconnect.unavailable', { provider })}</p>}
    >
      <p>{t('connect.disconnect.intro')}</p>
      <ul>
        <li>{t('connect.disconnect.li1', { provider })}</li>
        <li>{t('connect.disconnect.li2')}</li>
        <li>{t('connect.disconnect.li3')}</li>
      </ul>
      {providerKey === 'microsoft' && <p>{t('connect.disconnect.microsoftNote')}</p>}
    </ConfirmDialog>
  );
}
