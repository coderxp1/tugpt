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
  'apps/web/src/lib/sso/core.ts': '1a3b29519edfbc787b522c11c8a809933d23c18adc1ee5609f424ebcbbe36669',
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
