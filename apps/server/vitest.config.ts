import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    // Browser-driving tests fight over focus if run in parallel.
    fileParallelism: false,
    env: {
      // Chromium allows one process per profile directory. Without its own,
      // the suite collides with a dev server that is already running.
      BROWSER_PROFILE_DIR: '.playwright-profile-test',
      HEADLESS: 'true',
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Measure the whole server, not just what the tests happen to import.
      include: ['src/**/*.ts'],
      exclude: [
        'src/index.ts', // process entrypoint
        'src/worker.ts', // process entrypoint
        'src/scripts/**', // one-off CLIs, exercised manually
        'src/**/*.d.ts',
      ],
    },
  },
});
