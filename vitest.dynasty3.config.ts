import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

/**
 * Three-season dynasty identity/disposition/contract run (D1, D4/D14, D9, D10).
 * About 18 minutes, so it lives in the nightly/manual tier next to
 * durability:5 and is excluded from the required `durability:test` tier.
 * Run via `npm run durability:dynasty3`.
 */
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src/ui', import.meta.url)) },
  },
  test: {
    include: ['tests/durability/dynastyThreeSeasonIdentity.worker.test.js'],
    environment: 'node',
    testTimeout: 1_800_000,
    hookTimeout: 200_000,
  },
});
