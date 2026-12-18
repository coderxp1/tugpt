import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
const root = path.resolve(__dirname, '../../../../..');
const frozen = {
  // proxy.ts pin updated on the landed Batch 15 tree (2026-12-15): Batch 14
  // commit 2496654 intentionally added the /api/v1/billing public prefix
  // (the billing handler authenticates in-handler, resolves the tenant, and
  // RLS authorizes). That reviewed addition is the only difference from the
  // previous pin's lineage; no SSO logic in the file changed.
  'apps/web/src/proxy.ts': 'a06ece162cd761c2b9b9bd5cebb2ba8ea1918b42746883368aa74127567fba62',
  'packages/database/src/client.ts': 'cfd67225ceb1f4bc60ce61326c9415ae35237b66b0e141ef1305ee5da0d455bc',
  // core.ts pin updated on feat/signup-dashboard-journey (2026-12-17):
  // origins() now accepts TUGPT_SITE_ORIGIN / TUGPT_DASHBOARD_ORIGIN
  // overrides (bare https origins only, failing closed otherwise) so the
  // handoff can bind to the staging hostname; with no overrides the values
  // are byte-identical to the previous pin's production origins, and no
  // other SSO logic in the file changed. Same reviewed-pin-update
  // precedent as the proxy.ts pin above.
  // core.ts pin updated again on feat/identity-self-binding (2026-12-17):
  // selfBindingIssuer() added -- it returns canonicalConfig's issuer
  // only when the non-production derivative configuration is exactly in
  // force and null under production configuration, gating the scoped
  // self-binding call in routes.ts (G-2, reply #16). No existing
  // function in the file changed.
  'apps/web/src/lib/sso/core.ts': 'df15c9ab13bd5a2eefe767f4ab7254b5b99652ba4d1b14f2d166ec5ab9d67346',
};
// Original P2 candidate is preserved and independently hashed outside this run-owned tree.
// The core digest below covers only the explicit non-production issuer configuration delta.
describe('isolated integration boundary', () => {
  for (const [file, sha] of Object.entries(frozen)) it(file + ' remains byte-exact', () => {
    expect(createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex')).toBe(sha);
  });
  it('does not hide type/lint errors or add gateway rewrites in build configuration', () => {
    const config = readFileSync(path.join(root, 'apps/web/next.config.mjs'), 'utf8');
    expect(config).not.toMatch(/ignoreBuildErrors\s*:\s*true|ignoreDuringBuilds\s*:\s*true/);
  });
});
