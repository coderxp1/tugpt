import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * Guard for the shared design-token layer. The landing page at tugpt.pro
 * is the platform's authoritative visual reference; these tests pin the
 * token source to the values extracted from the repository's records of
 * the website's design (hub.module.css [W] and reference.module.css [R],
 * see design-tokens.css header) so a future edit cannot quietly drift a
 * core brand value or drop the layer from the app shell.
 */

const here = dirname(fileURLToPath(import.meta.url));
const tokensCss = readFileSync(join(here, 'design-tokens.css'), 'utf8');
const globalsCss = readFileSync(join(here, '../app/globals.css'), 'utf8');

describe('shared design tokens', () => {
  it('globals.css loads the token layer and defaults the app from it', () => {
    expect(globalsCss).toContain('@import "../styles/design-tokens.css"');
    expect(globalsCss).toContain('--background: var(--tugpt-paper)');
    expect(globalsCss).toContain('font-family: var(--tugpt-font-body)');
    // The retired boilerplate must not come back.
    expect(globalsCss).not.toContain('Arial, Helvetica, sans-serif');
    expect(globalsCss).not.toContain('--font-geist-sans');
  });

  it('pins the core brand colors to the website-derived values', () => {
    expect(tokensCss).toContain('--tugpt-ink: #171715');
    expect(tokensCss).toContain('--tugpt-ink-deep: #0f0f0f');
    expect(tokensCss).toContain('--tugpt-paper: #f5f4ee');
    expect(tokensCss).toContain('--tugpt-yellow: #ffe436');
    expect(tokensCss).toContain('--tugpt-yellow-signal: #fff100');
    expect(tokensCss).toContain('--tugpt-pink: #ffb7d2');
    expect(tokensCss).toContain('--tugpt-pink-signal: #fa0cf7');
    expect(tokensCss).toContain('--tugpt-text-muted: #686963');
    expect(tokensCss).toContain('--tugpt-line: #deded6');
  });

  it('pins the brand typefaces and self-hosted font loading', () => {
    // Licensed faces only (font-remediation release e2a31d9): the original
    // Gravity and Rooftop faces were not licensed for TuGPT and must never
    // be reintroduced here or anywhere else in the app.
    expect(tokensCss).toContain("--tugpt-font-display: 'Manrope'");
    expect(tokensCss).toContain("--tugpt-font-body: 'Inter'");
    expect(tokensCss).toContain("--tugpt-font-mono: 'Cofo'");
    expect(tokensCss).toContain("url('/dashboard-assets/Manrope-ExtraBold.woff2')");
    expect(tokensCss).toContain("url('/dashboard-assets/Inter-Regular.woff2')");
    expect(tokensCss).toContain("url('/dashboard-assets/Inter-Bold.woff2')");
    expect(tokensCss).not.toContain('ManyChatGravity');
    expect(tokensCss).not.toContain('Rooftop-Regular');
    expect(tokensCss).not.toContain('Rooftop-Bold');
    expect(tokensCss).not.toContain('font-family: Gravity');
    expect(tokensCss).not.toContain('font-family: Rooftop');
    expect(tokensCss).not.toContain("'Gravity',");
    expect(tokensCss).not.toContain("'Rooftop',");
  });

  it('pins the shared radii and touch-target floors', () => {
    expect(tokensCss).toContain('--tugpt-radius-pill: 100px');
    expect(tokensCss).toContain('--tugpt-radius-card: 12px');
    expect(tokensCss).toContain('--tugpt-radius-panel: 16px');
    expect(tokensCss).toContain('--tugpt-button-min-height: 44px');
    expect(tokensCss).toContain('--tugpt-button-primary-min-height: 48px');
  });
});
