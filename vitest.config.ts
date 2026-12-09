import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    // Tests spawn real git and child processes; keep them isolated per file.
    pool: 'forks',
  },
});
