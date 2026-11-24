import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createLocalRunner,
  gitleaksCommand,
  parseGitleaksSarif,
  parseSemgrepSarif,
  semgrepCommand,
} from '../index.js';
import {
  FIXTURE_APP_DIR,
  fixtureSecret,
  plantFixtureSecret,
  withFixtureSecret,
} from '../test-support/fixture-secret.js';

// Opt-in: runs the real Semgrep and gitleaks on the fixture app through the local runner when
// CODEWARDEN_SEMGREP_BIN and CODEWARDEN_GITLEAKS_BIN point at them (CI has neither, so this is
// skipped there). Neither scanner touches the network with these flags. OSV-Scanner is left out
// because its online mode queries the OSV API; its captured output is tested instead.
const semgrepBin = process.env.CODEWARDEN_SEMGREP_BIN;
const gitleaksBin = process.env.CODEWARDEN_GITLEAKS_BIN;
const capture = (file: string): string =>
  readFileSync(new URL(`../fixtures/scanner-output/${file}`, import.meta.url), 'utf8');

describe.skipIf(semgrepBin === undefined || gitleaksBin === undefined)(
  'real scanners on the fixture app (opt-in)',
  () => {
    const runner = createLocalRunner({
      binaries: {
        semgrep: { command: semgrepBin ?? 'semgrep' },
        gitleaks: { command: gitleaksBin ?? 'gitleaks' },
        'osv-scanner': { command: 'osv-scanner' },
      },
      timeoutMs: 120_000,
    });

    it(
      'Semgrep finds what the capture recorded, with the same finding IDs',
      { timeout: 180_000 },
      async () => {
        const result = await runner.run(semgrepCommand(), { cwd: FIXTURE_APP_DIR });
        const scannerVersion = await runner.version('semgrep');
        const live = parseSemgrepSarif(result.stdout, { root: FIXTURE_APP_DIR, scannerVersion });
        const captured = parseSemgrepSarif(capture('semgrep.sarif'), { root: 'C:\\scan-root' });
        expect(live.problems).toEqual([]);
        expect(scannerVersion).toBe('1.184.0');
        // IDs depend on neither the scan root nor line numbers, so live and captured agree.
        expect(live.findings.map((f) => f.id).sort()).toEqual(
          captured.findings.map((f) => f.id).sort(),
        );
      },
    );

    it(
      'gitleaks finds the planted token and no finding contains it',
      { timeout: 120_000 },
      async () => {
        plantFixtureSecret();
        const result = await runner.run(gitleaksCommand(), { cwd: FIXTURE_APP_DIR });
        const scannerVersion = await runner.version('gitleaks');
        const live = parseGitleaksSarif(result.stdout, { root: FIXTURE_APP_DIR, scannerVersion });
        const captured = parseGitleaksSarif(withFixtureSecret(capture('gitleaks.sarif')), {
          root: 'C:\\scan-root',
          scannerVersion,
        });
        expect(scannerVersion).toBe('8.30.1');
        expect(live.findings.map((f) => f.id)).toEqual(captured.findings.map((f) => f.id));
        expect(JSON.stringify(live)).not.toContain(fixtureSecret());
        expect(live.secretValues.map((s) => s.value)).toEqual([fixtureSecret()]);
      },
    );
  },
);
