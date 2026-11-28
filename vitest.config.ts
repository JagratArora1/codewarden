import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

/**
 * A throwaway lifetime spend ledger (D77), so no test can ever touch the real one in the home
 * directory. Tests that use a ledger pass their own path; this is the safety net.
 */
const TEST_SPEND_LEDGER = join(
  tmpdir(),
  `codewarden-test-ledger-${String(process.pid)}`,
  'spend-ledger.jsonl',
);

export default defineConfig({
  resolve: {
    // Tests import workspace packages from source, so `npm test` never needs a build first.
    alias: {
      '@codewarden/core': src('./packages/core/src/index.ts'),
      '@codewarden/db': src('./packages/db/src/index.ts'),
      '@codewarden/github-app': src('./apps/github-app/src/index.ts'),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'evals/src/**/*.test.ts'],
    environment: 'node',
    // No test may reach the network or a paid API (Anthropic or OpenAI); live calls belong to
    // `npm run eval -- --live`. The provider and the lifetime cap fall back to their defaults.
    env: {
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      CODEWARDEN_TRIAGE_PROVIDER: '',
      CODEWARDEN_LIFETIME_BUDGET_USD: '',
      CODEWARDEN_SPEND_LEDGER: TEST_SPEND_LEDGER,
    },
    restoreMocks: true,
    // File-heavy tests (dataset loader, OSV archive) passed 5 s on a busy Windows machine
    // (2026-11-25 and 11-26); 15 s still catches a hang.
    testTimeout: 15_000,
  },
});
