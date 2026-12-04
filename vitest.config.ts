import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/**/*.test.ts'],
          exclude: ['test/failing/**'],
        },
      },
      {
        // Tests that fail on purpose, against our own design. Run with `pnpm test:failing`.
        test: {
          name: 'failing',
          include: ['test/failing/**/*.test.ts'],
        },
      },
    ],
  },
});
