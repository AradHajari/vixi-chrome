import { defineConfig } from "vitest/config";

// Benchmarks against other browser MCP servers: `npm run bench:pages` (network access, a few minutes).
export default defineConfig({
  test: {
    include: ["bench/**/*.bench.ts"],
    testTimeout: 7_200_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
