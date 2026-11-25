import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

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
    // No test may reach the network or the Anthropic API; live calls belong to `npm run eval -- --live`.
    env: { ANTHROPIC_API_KEY: '' },
    restoreMocks: true,
  },
});
