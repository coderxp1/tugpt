import Link from 'next/link';
import { createTranslator, type Locale } from '@/i18n';
import { createSsoControlClient } from '@/lib/supabase/server';
import { PLATFORM_CAPABILITY_DEFINITIONS, listEntitledCapabilities } from '@/lib/platform/capabilities';
import { createPlatformRepository } from '@/lib/platform/platform-repo';
import s from './control.module.css';

/**
 * "TuGPT capabilities" on the Dashboard Overview: the platform capabilities
 * TuGPT itself provides (starting with video generation), brought to the
 * first screen after login so the MCP + video story is visible without
 * opening Integrations. Read-only and provider-neutral — only TuGPT's own
 * capability definitions (name, description) render here; no provider
 * identity, endpoint, credential or admin control crosses into this panel.
 *
 * State is derived exactly the way the Integrations "Provided by TuGPT"
 * section and Workspace chat derive it: a capability shows as available
 * only when listEntitledCapabilities returns it for this organization
 * RIGHT NOW (entitlement flag on, operator binding enabled, bound endpoint
 * resolving with the bound tool present). Anything else — including a
 * failed check — shows as not available yet; the panel never claims more
 * than Chat would actually offer.
 */
export async function HubCapabilities({ organizationId, locale }: { organizationId: string; locale: Locale }) {
  const t = createTranslator(locale);
  let entitled = new Set<string>();
  try {
    const db = await createSsoControlClient();
    const caps = await listEntitledCapabilities(db, createPlatformRepository(db), organizationId);
    entitled = new Set(caps.map((c) => c.capabilityKey));
  } catch {
    entitled = new Set();
  }
  return (
    <section aria-labelledby="hub-capabilities">
      <div className={s.secHead}>
        <h2 id="hub-capabilities">{t('hub.capabilities.title')}</h2>
        <p>{t('hub.capabilities.lead')}</p>
      </div>
      <ul className={s.grid}>
        {PLATFORM_CAPABILITY_DEFINITIONS.map((def) => {
          const available = entitled.has(def.key);
          const name = t.maybe(`connect.platform.cap.${def.key}.name`, def.displayName);
          const description = t.maybe(`connect.platform.cap.${def.key}.desc`, def.description);
          return (
            <li key={def.key} className={s.card} data-capability={def.key} data-state={available ? 'available' : 'not_available'}>
              <div className={s.cardTop}>
                <h3>{name}</h3>
                <span className={`${s.badge} ${available ? s.ready : s.off}`}>
                  {available ? t('connect.platform.available') : t('connect.platform.notAvailable')}
                </span>
              </div>
              <p>{description}</p>
              <p className={s.who}>{available ? t('connect.platform.availableNote') : t('connect.platform.notAvailableNote')}</p>
            </li>
          );
        })}
      </ul>
      <p>
        <Link href="/dashboard/connect" prefetch={false} className={s.action}>
          {t('hub.capabilities.viewAll')} <span aria-hidden="true">→</span>
        </Link>
      </p>
    </section>
  );
}
