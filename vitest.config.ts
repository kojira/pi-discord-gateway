import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup-timeouts.ts'],
    environment: 'node',
    // Many tests start real processes; slow CI runners need far longer than a desktop.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
