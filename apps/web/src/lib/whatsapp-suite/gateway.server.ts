/**
 * Server-side selection of the WhatsApp gateway for the suite page.
 *
 * There is deliberately NO real gateway wired here yet: the OpenWA
 * adapter is a separate workstream and no gateway is configured for
 * real use. Until it lands and is verified live, the suite can only
 * run in one of two honest modes:
 *
 * - preview: TUGPT_WHATSAPP_DEV_PREVIEW=1 (local development only) —
 *   the development adapter's labelled sample data.
 * - unavailable: everything else, including production — no accounts,
 *   nothing shown as connected.
 */

import { DevWhatsAppGateway } from './dev-gateway';
import { EMPTY_OPTIONS, type WhatsAppGatewayAdapter, type WhatsAppSuiteState } from './contract';

export function devPreviewEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TUGPT_WHATSAPP_DEV_PREVIEW === '1';
}

export async function getWhatsAppSuiteState(
  adapter?: WhatsAppGatewayAdapter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WhatsAppSuiteState> {
  const gw = adapter ?? (devPreviewEnabled(env) ? new DevWhatsAppGateway() : null);
  if (!gw) {
    return { mode: 'unavailable', accounts: [], options: EMPTY_OPTIONS, conversations: [] };
  }
  const [accounts, options, conversations] = await Promise.all([
    gw.listAccounts(),
    gw.configOptions(),
    gw.listConversations(),
  ]);
  return { mode: gw.kind === 'development' ? 'preview' : 'unavailable', accounts, options, conversations };
}
