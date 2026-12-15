import process from 'node:process';
import { defineConfig } from 'vitest/config';

const grant = Number(process.env.VERIFICATION_GRANTED);

export default defineConfig({
  test: {
    ...(Number.isSafeInteger(grant) &&
    grant > 0 &&
    (process.env.VERIFICATION_MODE !== 'observe' || grant === 1)
      ? { maxWorkers: grant }
      : {}),
    projects: [
      {
        test: {
          name: 'node',
          setupFiles: ['test/setup-node.js'],
          include: ['**/*.test.js'],
          exclude: ['app/**/*.test.js', 'node_modules/**', '.worktrees/**'],
          environment: 'node',
          restoreMocks: true
        }
      },
      {
        test: {
          name: 'jsdom',
          setupFiles: ['test/setup-vitest.js'],
          include: ['app/**/*.test.js'],
          exclude: ['node_modules/**', '.worktrees/**'],
          environment: 'jsdom',
          restoreMocks: true
        }
      }
    ]
  }
});
