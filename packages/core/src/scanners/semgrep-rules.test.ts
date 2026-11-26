import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createDockerRunner,
  createLocalRunner,
  SANDBOX_SCAN_ROOT,
  SEMGREP_ENV,
  SEMGREP_RULES_DIR,
  type ScannerCommand,
  type ScannerRunner,
} from '../index.js';

// codewarden's Semgrep rules and their tests: annotated samples in fixtures/semgrep-rules/,
// where a "ruleid" comment marks a line the rule must flag and an "ok" comment a near miss it
// must not. The samples live outside the rules directory, so the sandbox mounts (and the eval
// rules digest hashes) rule files only.
const RULE_TESTS_DIR = fileURLToPath(new URL('../fixtures/semgrep-rules/', import.meta.url));
const RULES_FILE = new URL('../../rules/semgrep/javascript.yml', import.meta.url);

const ruleIds = (): string[] =>
  [...readFileSync(RULES_FILE, 'utf8').matchAll(/^ {2}- id: (\S+)$/gmu)].map((m) => m[1] ?? '');

/** Rule IDs per annotation kind across every sample file. */
function annotations(): { ruleid: Set<string>; ok: Set<string> } {
  const found = { ruleid: new Set<string>(), ok: new Set<string>() };
  for (const file of readdirSync(RULE_TESTS_DIR)) {
    const text = readFileSync(`${RULE_TESTS_DIR}${file}`, 'utf8');
    for (const match of text.matchAll(/\/\/ (ruleid|ok): (.+)$/gmu)) {
      const kind = match[1] === 'ruleid' ? 'ruleid' : 'ok';
      for (const id of (match[2] ?? '').split(',')) found[kind].add(id.trim());
    }
  }
  return found;
}

describe('the Semgrep rule pack', () => {
  it('has about two dozen rules with unique codewarden IDs', () => {
    const ids = ruleIds();
    expect(ids.length).toBeGreaterThanOrEqual(25);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^codewarden\.javascript\.[a-z0-9-]+$/u);
  });

  it('gives every rule a CWE, an OWASP category, a confidence and a message', () => {
    const blocks = readFileSync(RULES_FILE, 'utf8')
      .split(/^ {2}- id: /mu)
      .slice(1);
    expect(blocks).toHaveLength(ruleIds().length);
    for (const block of blocks) {
      const id = block.split('\n')[0];
      expect(block, `${String(id)}: CWE`).toMatch(/- ["']CWE-\d+: /u);
      expect(block, `${String(id)}: OWASP`).toMatch(/- A\d\d:2021 - /u);
      expect(block, `${String(id)}: confidence`).toMatch(/confidence: (LOW|MEDIUM|HIGH)/u);
      expect(block, `${String(id)}: severity`).toMatch(
        /severity: (INFO|WARNING|ERROR|LOW|MEDIUM|HIGH|CRITICAL)/u,
      );
      expect(block, `${String(id)}: message`).toMatch(/message: >-\n/u);
    }
  });

  it('tests every rule with at least one finding and one near miss', () => {
    const { ruleid, ok } = annotations();
    for (const id of ruleIds()) {
      expect(ruleid.has(id), `${id} has no "ruleid" sample`).toBe(true);
      expect(ok.has(id), `${id} has no "ok" sample`).toBe(true);
    }
    // No annotation names a rule that doesn't exist (a typo would silently test nothing).
    const known = new Set(ruleIds());
    for (const id of [...ruleid, ...ok]) expect(known.has(id), id).toBe(true);
  });
});

// Opt-in: Semgrep's own test runner (`semgrep --test`, Semgrep 1.184.0) over the samples, with
// the local Semgrep (CODEWARDEN_SEMGREP_BIN) or else the sandbox image (CODEWARDEN_SANDBOX_IMAGE,
// which CI's `sandbox` job sets). Neither touches the network. The image runs the rules copied
// into it at build time, so with an image older than the rules this fails: rebuild it with
// `npm run sandbox:build`.
const semgrepBin = process.env.CODEWARDEN_SEMGREP_BIN ?? '';
const image = process.env.CODEWARDEN_SANDBOX_IMAGE ?? '';

function ruleTestRun(): { runner: ScannerRunner; cwd: string } {
  if (semgrepBin !== '') {
    return {
      runner: createLocalRunner({
        binaries: {
          semgrep: { command: semgrepBin },
          gitleaks: { command: 'gitleaks' },
          'osv-scanner': { command: 'osv-scanner' },
        },
        timeoutMs: 600_000,
      }),
      cwd: RULE_TESTS_DIR,
    };
  }
  return {
    runner: createDockerRunner({ image, sourceDir: RULE_TESTS_DIR }),
    cwd: SANDBOX_SCAN_ROOT,
  };
}

describe.skipIf(semgrepBin === '' && image === '')('semgrep --test on the rules (opt-in)', () => {
  it('passes every rule test', { timeout: 900_000 }, async () => {
    const { runner, cwd } = ruleTestRun();
    // A config directory, not a file: Semgrep pairs javascript.yml with javascript.{js,ts}.
    const command: ScannerCommand = {
      tool: 'semgrep',
      args: [
        '--test',
        '--metrics=off',
        '--disable-version-check',
        '--config',
        SEMGREP_RULES_DIR,
        '.',
      ],
      env: SEMGREP_ENV,
      // 1 means a rule test failed; the output below says which.
      okExitCodes: [0, 1],
    };
    const result = await runner.run(command, { cwd });
    const output = `${result.stdout}\n${result.stderrTail}`;
    expect(result.exitCode, output).toBe(0);
    const total = ruleIds().length;
    expect(output).toContain(`${String(total)}/${String(total)}: ✓ All tests passed`);
  });
});
