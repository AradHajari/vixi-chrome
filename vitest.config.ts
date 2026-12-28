import { defineConfig } from "vitest/config";

// Node 25+ ships its own globalThis.localStorage/sessionStorage (undefined without --localstorage-file), and it shadows
// happy-dom's, so page-agent storage tests saw `undefined`. Turn Node's off where the flag exists (Node >= 22.4).
const NO_NODE_WEBSTORAGE = "--no-experimental-webstorage";
const execArgv = process.allowedNodeEnvironmentFlags.has(NO_NODE_WEBSTORAGE)
  ? [NO_NODE_WEBSTORAGE]
  : [];

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: "test/setup.ts",
    environment: "node",
    execArgv,
    environmentOptions: {
      happyDOM: {
        url: "https://fixture.test/page",
        settings: {
          disableIframePageLoading: true,
          disableJavaScriptFileLoading: true,
          disableCSSFileLoading: true,
          handleDisabledFileLoadingAsSuccess: true,
        },
      },
    },
  },
});
