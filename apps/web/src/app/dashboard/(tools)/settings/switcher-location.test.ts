import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Exactly one organization-switcher location in the Dashboard (paul §3,
 * 2026-12-09). The frame (components/hub/DashboardFrame) mounts the switcher
 * in its sidebar account area on every Dashboard page — including Settings.
 * The Settings page itself must therefore NOT mount a second one: before this
 * guard it did, so the Settings page rendered two switchers at once.
 *
 * Source-level on purpose: the Settings page is a server component whose
 * render needs a live session and database, while the invariant being guarded
 * is which components the two surfaces mount.
 */
const settingsPage = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
const frame = readFileSync(join(__dirname, '../../../../components/hub/DashboardFrame.tsx'), 'utf8');

describe('single organization-switcher location', () => {
  it('the Settings page does not mount an OrganizationSwitcher', () => {
    expect(settingsPage).not.toContain('OrganizationSwitcher');
  });

  it('the Settings page points to the one switcher location instead', () => {
    expect(settingsPage).toContain("t('settings.org.switchLocation')");
  });

  it('the frame mounts the switcher exactly once', () => {
    const mounts = frame.match(/<OrganizationSwitcher/g) ?? [];
    expect(mounts).toHaveLength(1);
  });
});
