import { createTranslator, type Locale } from '@/i18n';
import { createSsoControlClient } from '@/lib/supabase/server';
import { PLATFORM_CAPABILITY_DEFINITIONS, listEntitledCapabilities } from '@/lib/platform/capabilities';
import { createPlatformRepository } from '@/lib/platform/platform-repo';
import s from './connect.module.css';

/**
 * "Provided by TuGPT" (Plan B6 presentation, ADR-022): platform capabilities
 * TuGPT itself offers, shown above the customer's own MCP servers. Read-only:
 * no endpoint, provider, credential or admin control crosses into this
 * section — only TuGPT's own capability definitions (name, description).
 *
 * State is derived exactly the way Workspace chat derives it
 * (platformToolsetForTurn): a capability shows as available only when
 * listEntitledCapabilities returns it for this organization RIGHT NOW —
 * the org's entitlement flag is on, an operator binding exists and is
 * enabled, and the bound endpoint resolves with the bound tool present.
 * Anything else — including a failed check — shows as not available yet:
 * the card never claims more than Chat would actually offer.
 */
export async function PlatformCapabilities({ organizationId, locale }: { organizationId: string; locale: Locale }) {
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
    <section className={s.section} aria-labelledby="platform-capabilities-title">
      <h2 id="platform-capabilities-title">{t('connect.platform.title')}</h2>
      <p className={s.lead}>{t('connect.platform.lead')}</p>
      <ul className={s.grid}>
        {PLATFORM_CAPABILITY_DEFINITIONS.map((def) => {
          const available = entitled.has(def.key);
          const name = t.maybe(`connect.platform.cap.${def.key}.name`, def.displayName);
          const description = t.maybe(`connect.platform.cap.${def.key}.desc`, def.description);
          return (
            <li key={def.key} className={s.card} data-capability={def.key} data-state={available ? 'available' : 'not_available'}>
              <div className={s.cardHead}>
                <span className={s.logo} aria-hidden="true">{name.charAt(0)}</span>
                <div><h2>{name}</h2></div>
                <span className={`${s.badge} ${available ? s.ok : s.off}`}>
                  {available ? t('connect.platform.available') : t('connect.platform.notAvailable')}
                </span>
              </div>
              <p className={s.next}>{description}</p>
              <p className={s.muted}>{available ? t('connect.platform.availableNote') : t('connect.platform.notAvailableNote')}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
