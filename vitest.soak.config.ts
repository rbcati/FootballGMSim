import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

/**
 * Real-worker multi-season soaks (e.g. the 10-season draft-pick economy run,
 * several minutes). Kept out of vitest.config.ts so the required `test:unit`
 * tier is unchanged; `npm run test:soak` runs this config after the existing
 * soak files.
 */
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src/ui', import.meta.url)) },
  },
  test: {
    include: ['tests/soak/**/*.soak.test.{js,ts}'],
    environment: 'node',
    testTimeout: 3_600_000,
    hookTimeout: 200_000,
  },
});
