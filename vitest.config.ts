import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'web/src/**/*.test.ts'],
    // Each file opens its own database connections. Too many files at once make
    // requests wait longer for one than they are allowed to.
    maxWorkers: 4,
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
});
