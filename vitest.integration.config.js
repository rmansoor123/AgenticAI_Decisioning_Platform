import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['backend/**/*.integration.js'],
    testTimeout: 120000,
    hookTimeout: 120000,
    fileParallelism: false,
    setupFiles: ['./backend/__tests__/integration-setup.js']
  }
});
