import type { ConnectProvider } from './contract';
import type { MessageKey } from '@/i18n/types';

/**
 * Presentational catalogue metadata for the integrations marketplace.
 *
 * This file is deliberately separate from the registry: the registry
 * (list_chat_capabilities) stays the single source of truth for which
 * providers exist for an organization, their states and their actions.
 * Everything here is static presentation — categories, brand colours,
 * wordmarks, and the "coming soon" products TuGPT plans to offer. A
 * coming-soon entry NEVER gets a connect action; a provider only becomes
 * connectable when a real registry row and a live OAuth flow exist.
 */

export type CatalogueCategory = 'google-workspace' | 'microsoft-365' | 'collaboration' | 'messaging' | 'crm' | 'development';

export const CATEGORIES: readonly { id: CatalogueCategory; titleKey: MessageKey }[] = [
  { id: 'google-workspace', titleKey: 'connect.market.category.google-workspace' },
  { id: 'microsoft-365', titleKey: 'connect.market.category.microsoft-365' },
  { id: 'collaboration', titleKey: 'connect.market.category.collaboration' },
  { id: 'messaging', titleKey: 'connect.market.category.messaging' },
  { id: 'crm', titleKey: 'connect.market.category.crm' },
  { id: 'development', titleKey: 'connect.market.category.development' },
];

/** Brand presentation for one catalogue entry (registry provider or product). */
export interface BrandMark {
  /** Short brand wordmark shown in the logo tile when no asset file exists. */
  wordmark: string;
  /** The provider's real brand colour, used as the tile background. */
  color: string;
  /** Text colour on top of `color` (brand tiles are white-on-colour unless noted). */
  onColor?: string;
}

/**
 * Official logo asset files, served from /brands/<id>.svg (see
 * public/brands/README.md for the per-asset provenance and the brand
 * guideline basis for each). Register an id here only when an official
 * asset, obtained from the provider's own brand/developer channels, has
 * actually been added to public/brands/. Providers whose guidelines
 * require written permission for logo use (Salesforce, Slack, HubSpot)
 * or that publish no third-party asset (Notion, GitLab) are deliberately
 * absent and keep the wordmark fallback — never a generic letter avatar,
 * and never a hotlinked external URL.
 */
export const LOGO_ASSETS: Readonly<Record<string, string>> = {
  // Registry providers. The Google provider connects Google Calendar
  // today, so it carries the official Google Calendar product icon —
  // Google's co-branding guidance permits product icons in a grid of
  // compatible products; the Google "G" logo itself is restricted to
  // non-business reference use, so it is not used here.
  google: '/brands/google.svg',
  microsoft: '/brands/microsoft.svg',
  // Google Workspace products (official product icons, Google CDN).
  gmail: '/brands/gmail.svg',
  'google-drive': '/brands/google-drive.svg',
  'google-docs': '/brands/google-docs.svg',
  'google-sheets': '/brands/google-sheets.svg',
  // Microsoft 365 products (official product icons, Microsoft Fluent UI
  // product-icon library, served from Microsoft's Office CDN).
  'outlook-mail': '/brands/outlook-mail.svg',
  excel: '/brands/excel.svg',
  teams: '/brands/teams.svg',
  onedrive: '/brands/onedrive.svg',
  sharepoint: '/brands/sharepoint.svg',
  // Collaboration (official logo packs from Atlassian Design).
  jira: '/brands/jira.svg',
  confluence: '/brands/confluence.svg',
  // CRM (official brand assets published by each provider).
  zoho: '/brands/zoho.svg',
  odoo: '/brands/odoo.svg',
  // Development (official logo pack from GitHub's brand site).
  github: '/brands/github.svg',
};

/** Brand marks for the registry-backed providers (keys are providerKeys). */
export const PROVIDER_BRAND: Readonly<Record<ConnectProvider, BrandMark>> = {
  google: { wordmark: 'Google', color: '#4285F4' },
  microsoft: { wordmark: 'Microsoft 365', color: '#0078D4' },
};

/** The marketplace category each registry provider is listed under. */
export const PROVIDER_CATEGORY: Readonly<Record<ConnectProvider, CatalogueCategory>> = {
  google: 'google-workspace',
  microsoft: 'microsoft-365',
};

export interface ComingSoonEntry extends BrandMark {
  /** Stable catalogue id; also the logo-asset filename stem. */
  id: string;
  /** Full product name shown on the card. */
  name: string;
  category: CatalogueCategory;
  /** i18n key of the one-line description. */
  blurbKey: MessageKey;
}

const soon = (id: string, name: string, category: CatalogueCategory, wordmark: string, color: string, onColor?: string): ComingSoonEntry => ({
  // Every id below has a matching connect.market.blurb.<id> entry in both
  // dictionaries (the parity test guards EN/ES drift; ids are literals here).
  id, name, category, wordmark, color, onColor, blurbKey: `connect.market.blurb.${id}` as MessageKey,
});

/**
 * Planned products, shown only in the "Coming soon" section with no
 * connect action. Google Calendar and Outlook Calendar are absent on
 * purpose: they are the registry-backed providers above (Google /
 * Microsoft 365 cards), live today.
 */
export const COMING_SOON: readonly ComingSoonEntry[] = [
  // Google Workspace
  soon('gmail', 'Gmail', 'google-workspace', 'Gmail', '#EA4335'),
  soon('google-drive', 'Google Drive', 'google-workspace', 'Drive', '#1FA463'),
  soon('google-docs', 'Google Docs', 'google-workspace', 'Docs', '#4285F4'),
  soon('google-sheets', 'Google Sheets', 'google-workspace', 'Sheets', '#34A853'),
  // Microsoft 365
  soon('outlook-mail', 'Outlook Mail', 'microsoft-365', 'Outlook', '#0072C6'),
  soon('excel', 'Excel', 'microsoft-365', 'Excel', '#217346'),
  soon('teams', 'Microsoft Teams', 'microsoft-365', 'Teams', '#6264A7'),
  soon('onedrive', 'OneDrive', 'microsoft-365', 'OneDrive', '#0364B8'),
  soon('sharepoint', 'SharePoint', 'microsoft-365', 'SharePoint', '#038387'),
  // Messaging. WhatsApp Business is in development behind the OpenWA
  // gateway (an unofficial gateway, never presented as an official Meta
  // integration): it stays a coming-soon entry with no connect action
  // until a real connection is verified live. Meta's brand assets are
  // distributed only through its brand resource centre, so the entry
  // keeps the wordmark fallback — but in TuGPT's own tile treatment
  // (ink #171715 with the signal-yellow wordmark, the connect card
  // `.logo` colours), not a third-party brand colour: paul's design
  // direction is that the suite adds no colours or fonts beyond the
  // TuGPT palette (see OPENWA-DESIGN-CONFORMANCE.md).
  soon('whatsapp', 'WhatsApp Business', 'messaging', 'WhatsApp', '#171715', '#ffe436'),
  // Collaboration and knowledge
  soon('slack', 'Slack', 'collaboration', 'Slack', '#4A154B'),
  soon('notion', 'Notion', 'collaboration', 'Notion', '#111111'),
  soon('jira', 'Jira', 'collaboration', 'Jira', '#0052CC'),
  soon('confluence', 'Confluence', 'collaboration', 'Confluence', '#172B4D'),
  // CRM
  soon('salesforce', 'Salesforce', 'crm', 'Salesforce', '#1798C1'),
  soon('hubspot', 'HubSpot', 'crm', 'HubSpot', '#FF7A59'),
  soon('zoho', 'Zoho CRM', 'crm', 'Zoho', '#E42527'),
  soon('odoo', 'Odoo', 'crm', 'Odoo', '#714B67'),
  // Development
  soon('github', 'GitHub', 'development', 'GitHub', '#171515'),
  soon('gitlab', 'GitLab', 'development', 'GitLab', '#FC6D26'),
  soon('custom-apis', 'Custom APIs', 'development', 'API', '#555650'),
];
