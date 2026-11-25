import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createDockerRunner,
  parseGitleaksSarif,
  parseOsvScannerJson,
  parseSemgrepSarif,
  SANDBOX_SCAN_ROOT,
  scanDirectory,
  type ScannerTool,
} from '../index.js';
import {
  FIXTURE_APP_DIR,
  fixtureSecret,
  plantFixtureSecret,
  withFixtureSecret,
} from '../test-support/fixture-secret.js';

// The real scanners in the sandbox on the fixture app (tasks 6.2 and 6.3). Opt-in: needs Docker
// and CODEWARDEN_SANDBOX_IMAGE; the OSV-Scanner part also needs CODEWARDEN_OSV_DB_DIR, an OSV
// offline database with at least the npm archive (`npm run osv-db:refresh -- <dir> npm`).
// Finding IDs depend on neither the scan root nor line numbers, so sandbox findings must equal
// the ones captured from the local scanners on Windows (D25).
const image = process.env.CODEWARDEN_SANDBOX_IMAGE ?? '';
const osvDatabaseDir = process.env.CODEWARDEN_OSV_DB_DIR ?? '';
const capture = (file: string): string =>
  readFileSync(new URL(`../fixtures/scanner-output/${file}`, import.meta.url), 'utf8');

describe.skipIf(image === '')('real scanners in the Docker sandbox (opt-in)', () => {
  const tools: ScannerTool[] =
    osvDatabaseDir === '' ? ['semgrep', 'gitleaks'] : ['semgrep', 'gitleaks', 'osv-scanner'];

  it(
    `scans the fixture app with ${tools.join(', ')} and finds what the capture recorded`,
    { timeout: 900_000 },
    async () => {
      plantFixtureSecret();
      const runner = createDockerRunner({
        image,
        sourceDir: FIXTURE_APP_DIR,
        ...(osvDatabaseDir === '' ? {} : { osvDatabaseDir }),
      });
      const report = await scanDirectory({ root: SANDBOX_SCAN_ROOT, runner, tools });

      expect(
        report.scanners.map(({ tool, status, version, error }) => ({
          tool,
          status,
          version,
          error,
        })),
      ).toEqual(
        tools.map((tool) => ({
          tool,
          status: 'ok',
          version: { semgrep: '1.184.0', gitleaks: '8.30.1', 'osv-scanner': '2.7.0' }[tool],
          error: undefined,
        })),
      );
      expect(report.complete).toBe(true);
      expect(report.scanners.flatMap((scanner) => scanner.problems)).toEqual([]);

      const root = 'C:\\scan-root';
      const expected = [
        ...parseSemgrepSarif(capture('semgrep.sarif'), { root }).findings,
        ...parseGitleaksSarif(withFixtureSecret(capture('gitleaks.sarif')), {
          root,
          scannerVersion: '8.30.1',
        }).findings,
        ...(tools.includes('osv-scanner')
          ? parseOsvScannerJson(capture('osv-scanner.json'), {
              root: 'C:/scan-root',
              scannerVersion: '2.7.0',
            }).findings
          : []),
      ];
      expect(report.findings.map((finding) => finding.id).sort()).toEqual(
        expected.map((finding) => finding.id).sort(),
      );
      expect(JSON.stringify(report)).not.toContain(fixtureSecret());
    },
  );
});
