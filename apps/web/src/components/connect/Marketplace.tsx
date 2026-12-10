'use client';

import { useMemo, useState, type ReactNode } from 'react';
import type { CapabilityState } from '@/lib/chat/store';
import type { ConnectProvider } from '@/lib/connect-ui/contract';
import { CATEGORIES, COMING_SOON, type BrandMark, type CatalogueCategory, type ComingSoonEntry } from '@/lib/connect-ui/catalogue';
import { useT } from '@/i18n/provider';
import { ProviderLogo } from './ProviderLogo';
import s from './connect.module.css';

export interface MarketplaceCapability {
  capabilityKey: string;
  /** Customer-language capability name (registry description, localised server-side). */
  label: string;
  permissionClass: string;
  /** Whether Chat has a registered tool for this capability today. */
  inChat: boolean;
}

/**
 * One registry-backed provider, as plain data from the server page.
 * The registry (list_chat_capabilities) remains the source of truth: this
 * shape is a projection of its rows, never a second catalogue.
 */
export interface MarketplaceProviderData {
  key: string;
  name: string;
  known: ConnectProvider | null;
  state: CapabilityState;
  brand: BrandMark;
  /** Marketplace category, or null for a registry provider with no catalogue mapping yet. */
  category: CatalogueCategory | null;
  blurb: string | null;
  caps: readonly MarketplaceCapability[];
  /** "What is not part of TuGPT yet" note (known providers). */
  later: string | null;
  /** How-connecting steps (known providers that are not connected). */
  how: readonly string[] | null;
  /** Status line: what happens next for this provider. */
  next: string;
  noChatList: string | null;
  /** The provider-level actions (ProviderActions), rendered by the page. */
  actions: ReactNode;
  /**
   * MERGE POINT (feat/m365-tasks): per-capability Connect/Reconnect buttons.
   * That branch's CapabilityActions component renders one element per
   * capability; the page passes them keyed by capabilityKey and they are
   * shown next to the matching capability row in the details panel. The
   * gating (owner/admin + requires_connection + usable start route) stays
   * inside CapabilityActions itself, exactly as on that branch.
   */
  capabilityActions?: Readonly<Record<string, ReactNode>>;
}

const TONE: Record<CapabilityState, string> = { connected: s.ok, requires_connection: s.idle, disabled_by_policy: s.off, not_available: s.off };

const norm = (v: string) => v.toLocaleLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function ProviderCard({ p }: { p: MarketplaceProviderData }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = `market-details-${p.key}`;
  return (
    <li id={`provider-${p.key}`} className={s.mpCard} data-provider={p.key} data-state={p.state}>
      <div className={s.mpHead}>
        <ProviderLogo id={p.key} name={p.name} brand={p.brand} />
        <span className={`${s.badge} ${TONE[p.state]}`}>{t(`connect.state.${p.state}`)}</span>
      </div>
      <h3 className={s.mpName}>{p.name}</h3>
      {p.blurb && <p className={s.mpBlurb}>{p.blurb}</p>}
      {p.actions}
      <button
        type="button"
        className={s.linkButton}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? t('connect.market.hideDetails') : t('connect.market.details')}
      </button>
      {open && (
        <div id={panelId} className={s.mpDetails}>
          <h4 className={s.sub}>{p.state === 'connected' ? t('connect.provider.canDo') : t('connect.provider.willProvide')}</h4>
          <ul className={s.caps}>
            {p.caps.map((c) => (
              <li key={c.capabilityKey}>
                <span>
                  {c.label}
                  {!c.inChat && <em className={s.soon}> · {t('connect.provider.notInChatYet')}</em>}
                  {p.capabilityActions?.[c.capabilityKey]}
                </span>
                <small>{c.permissionClass === 'read' ? t('connect.perm.read') : t('connect.perm.changes')}</small>
              </li>
            ))}
          </ul>
          <p className={s.muted}>{t('connect.market.level.organization')}</p>
          {p.later && <p className={s.muted}>{p.later}</p>}
          {p.how && (
            <>
              <h4 className={s.sub}>{t('connect.provider.how')}</h4>
              <ol className={s.howList}>{p.how.map((step, i) => <li key={i}>{step}</li>)}</ol>
            </>
          )}
          <p className={s.next}><strong>{t('connect.provider.status')} </strong>{p.next}</p>
          {p.noChatList && <p className={s.muted}>{p.noChatList}</p>}
        </div>
      )}
    </li>
  );
}

function ComingSoonCard({ e }: { e: ComingSoonEntry }) {
  const t = useT();
  return (
    <li className={s.mpCard} data-testid={`coming-soon-${e.id}`} data-state="coming_soon">
      <div className={s.mpHead}>
        <ProviderLogo id={e.id} name={e.name} brand={e} />
        <span className={`${s.badge} ${s.off}`}>{t('connect.state.coming_soon')}</span>
      </div>
      <h3 className={s.mpName}>{e.name}</h3>
      <p className={s.mpBlurb}>{t(e.blurbKey)}</p>
      {/* Planned providers never render an action: nothing here can be connected yet. */}
    </li>
  );
}

/**
 * The integrations marketplace: registry-backed providers first (Connected,
 * then Available by category), then the planned catalogue as Coming soon.
 * Search filters every section by provider/product name, description,
 * category and capability name.
 */
export function Marketplace({ providers }: { providers: readonly MarketplaceProviderData[] }) {
  const t = useT();
  const [query, setQuery] = useState('');
  const q = norm(query.trim());

  const { connected, available, soon } = useMemo(() => {
    const catTitle = (id: CatalogueCategory | null) => {
      const key = CATEGORIES.find((c) => c.id === id)?.titleKey;
      return key ? t(key) : '';
    };
    const matchesProvider = (p: MarketplaceProviderData) =>
      !q || norm(p.name).includes(q) || norm(p.blurb ?? '').includes(q)
      || norm(catTitle(p.category)).includes(q)
      || p.caps.some((c) => norm(c.label).includes(q));
    const matchesSoon = (e: ComingSoonEntry) =>
      !q || norm(e.name).includes(q) || norm(t(e.blurbKey)).includes(q)
      || norm(catTitle(e.category)).includes(q);
    const vis = providers.filter(matchesProvider);
    return {
      connected: vis.filter((p) => p.state === 'connected'),
      available: vis.filter((p) => p.state !== 'connected'),
      soon: COMING_SOON.filter(matchesSoon),
    };
  }, [providers, q, t]);

  const nothing = connected.length === 0 && available.length === 0 && soon.length === 0;
  const byCategory = <T extends { category: CatalogueCategory }>(items: readonly T[]) =>
    CATEGORIES.map((c) => ({ cat: c, items: items.filter((i) => i.category === c.id) })).filter((g) => g.items.length > 0);

  return (
    <div>
      <div className={s.marketSearch}>
        <label htmlFor="market-search">{t('connect.market.searchLabel')}</label>
        <div className={s.searchBox}>
          <input
            id="market-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('connect.market.searchPh')}
          />
        </div>
      </div>

      {connected.length > 0 && (
        <section aria-labelledby="market-connected" className={s.marketSection}>
          <h2 id="market-connected">{t('connect.market.section.connected')}</h2>
          <ul className={s.grid}>{connected.map((p) => <ProviderCard key={p.key} p={p} />)}</ul>
        </section>
      )}

      {available.length > 0 && (
        <section aria-labelledby="market-available" className={s.marketSection}>
          <h2 id="market-available">{t('connect.market.section.available')}</h2>
          {available.some((p) => p.category === null) && (
            <ul className={s.grid}>{available.filter((p) => p.category === null).map((p) => <ProviderCard key={p.key} p={p} />)}</ul>
          )}
          {byCategory(available.filter((p) => p.category !== null) as (MarketplaceProviderData & { category: CatalogueCategory })[]).map(({ cat, items }) => (
            <div key={cat.id}>
              <h3 className={s.marketCat}>{t(cat.titleKey)}</h3>
              <ul className={s.grid}>{items.map((p) => <ProviderCard key={p.key} p={p} />)}</ul>
            </div>
          ))}
        </section>
      )}

      {soon.length > 0 && (
        <section aria-labelledby="market-soon" className={s.marketSection} data-testid="market-coming-soon">
          <h2 id="market-soon">{t('connect.market.section.comingSoon')}</h2>
          <p className={s.lead}>{t('connect.market.comingSoonLead')}</p>
          {byCategory(soon).map(({ cat, items }) => (
            <div key={cat.id}>
              <h3 className={s.marketCat}>{t(cat.titleKey)}</h3>
              <ul className={s.grid}>{items.map((e) => <ComingSoonCard key={e.id} e={e} />)}</ul>
            </div>
          ))}
        </section>
      )}

      {nothing && <p className={s.muted} role="status">{t('connect.market.noResults', { query: query.trim() })}</p>}
    </div>
  );
}
