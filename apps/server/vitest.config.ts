import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    // Test files share one database; run them one after another so TRUNCATEs don't collide.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
