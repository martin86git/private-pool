import { defineConfig } from "vitest/config";

// Kept separate from vite.config.ts so tests don't load the React Router / Shopify dev plugins.
export default defineConfig({
  test: {
    include: ["app/**/*.test.ts"],
    globalSetup: ["./test/global-setup.ts"],
    env: {
      // A local, throwaway database. Never point this at production.
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://pp@127.0.0.1:5433/private_pool_test",
    },
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
