'use client';

/**
 * The account screen: one canonical TuGPT identity, the provider identities
 * explicitly linked to it, and a deliberate way to add another.
 *
 * WHY THIS COMPONENT EXISTS AT ALL
 *
 * Signing in with GitHub and then with Google creates two Supabase users
 * unless the person deliberately links the second to the first. Email-based
 * auto-matching would hide that — and it is exactly what the owner's identity
 * rules forbid, because it lets whoever controls an email address absorb an
 * account. So the product has to say, on screen, which identities are one
 * person, and make linking an action rather than an inference.
 *
 * Linking is the only write path here, and it goes through the server route
 * `POST /api/v1/auth/identities/link`: Dashboard sessions are server-only, so
 * there is no browser Supabase client to call `linkIdentity` with. The route
 * starts the link against the server-side session and returns the provider
 * URL; this component only navigates to it. The session survives, and
 * Supabase attaches the new subject to the *existing* user rather than
 * creating another. Unlinking is deliberately not offered yet — it is a
 * destructive action that needs its own confirmation and a last-identity
 * guard, and a half-built version of it is worse than none.
 */

import { useState } from 'react';
import { createTranslator, formatDateTime } from '@/i18n';
import type { Locale } from '@/i18n/types';
import {
  linkableProviders,
  type LinkedIdentity,
  type LinkableProvider,
} from '@/lib/auth/identities';

export interface LinkedAccountsProps {
  /** The workspace-relative locale, resolved on the server from the org. */
  readonly locale: Locale;
  /**
   * Supabase's canonical user id. Shown verbatim because it is the thing that
   * must stay the same across both provider journeys — a person verifying SSO
   * needs to read it, not trust a sentence about it.
   */
  readonly canonicalUserId: string;
  readonly email: string | null;
  readonly identities: readonly LinkedIdentity[];
  /** Current path, so the provider returns the person here afterwards. */
  readonly returnTo: string;
}

export function LinkedAccounts({
  locale,
  canonicalUserId,
  email,
  identities,
  returnTo,
}: LinkedAccountsProps) {
  const t = createTranslator(locale);
  const [linking, setLinking] = useState<LinkableProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  const missing = linkableProviders(identities);

  const link = async (provider: LinkableProvider) => {
    setLinking(provider);
    setError(null);

    try {
      const response = await fetch('/api/v1/auth/identities/link', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tugpt-csrf': '1' },
        body: JSON.stringify({ provider, returnTo }),
      });

      if (!response.ok) {
        setError(t('accounts.linkFailed'));
        return;
      }

      const data = (await response.json()) as { url?: unknown };
      if (typeof data.url !== 'string' || data.url === '') {
        setError(t('accounts.linkFailed'));
        return;
      }

      // On success the browser leaves for the provider. Nothing after this
      // point runs in the page being replaced, so there is no state to update:
      // the person comes back to a freshly rendered server component that
      // reads the new identity list from Supabase.
      window.location.assign(data.url);
    } catch {
      setError(t('accounts.linkFailed'));
    } finally {
      setLinking(null);
    }
  };

  return (
    <section className="mx-auto max-w-3xl px-4 py-6">
      <h1 className="font-display text-xl font-bold text-ink">{t('accounts.title')}</h1>
      <p className="mt-1 text-sm text-secondary">{t('accounts.subtitle')}</p>

      <dl className="mt-6 rounded-card border border-line-card bg-surface p-4">
        <dt className="text-xs font-medium uppercase tracking-wide text-muted">
          {t('accounts.canonicalId')}
        </dt>
        <dd className="mt-1 break-all font-mono text-sm text-ink">{canonicalUserId}</dd>
        {email ? (
          <dd className="mt-1 text-sm text-secondary">{email}</dd>
        ) : null}
        <p className="mt-2 text-xs text-muted">{t('accounts.canonicalHint')}</p>
      </dl>

      <h2 className="font-display mt-8 text-base font-semibold text-ink">
        {t('accounts.linkedHeading')}
      </h2>

      {identities.length === 0 ? (
        <p className="mt-2 text-sm text-secondary">{t('accounts.noneLinked')}</p>
      ) : (
        <ul className="mt-3 divide-y divide-line rounded-card border border-line-card bg-surface">
          {identities.map((identity) => (
            <li key={identity.id} className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">
                  {t(identity.labelKey)}
                  <span className="ml-2 rounded-chip bg-success-wash px-2 py-0.5 text-xs font-medium text-success">
                    {t('accounts.linked')}
                  </span>
                </p>
                {identity.email ? (
                  <p className="truncate text-sm text-secondary">{identity.email}</p>
                ) : null}
              </div>
              {identity.lastSignInAt ? (
                <p className="text-xs text-muted">
                  {t('accounts.lastSignIn', {
                    at: formatDateTime(identity.lastSignInAt, locale),
                  })}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {error ? (
        <p role="alert" className="mt-4 rounded-card border border-danger-line bg-danger-wash p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {missing.length > 0 ? (
        <div className="mt-6">
          <h2 className="font-display text-base font-semibold text-ink">
            {t('accounts.linkHeading')}
          </h2>
          <p className="mt-1 text-sm text-secondary">{t('accounts.linkHint')}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {missing.map((provider) => (
              <button
                key={provider}
                type="button"
                disabled={linking !== null}
                onClick={() => void link(provider)}
                className="rounded-button border border-line-input bg-surface px-4 py-2 text-sm font-medium text-ink transition hover:bg-surface-hover disabled:opacity-50"
              >
                {linking === provider
                  ? t('accounts.linking')
                  : t('accounts.link', { provider: t(`accounts.provider.${provider}`) })}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <p className="mt-8 rounded-card border border-warning-line bg-warning-wash p-3 text-xs text-warning">
        {t('accounts.noAutoMerge')}
      </p>
    </section>
  );
}
