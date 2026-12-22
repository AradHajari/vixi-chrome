import { defineConfig } from "vitest/config";

// Real-browser tests: the built extension in Chromium, paired with the real MCP server. `npm run test:e2e`.
export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.ts"],
    testTimeout: 90_000,
    hookTimeout: 120_000,
    maxWorkers: 2, // each file has a browser and a server of its own
  },
});
