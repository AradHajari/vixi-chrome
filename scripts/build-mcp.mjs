// Bundles the stdio MCP server (src/mcp) into dist-mcp/cli.mjs: one file, no runtime dependencies.
//   node scripts/build-mcp.mjs
// Register it with any MCP client as {command: "node", args: ["<abs>/apps/browser-extension/dist-mcp/cli.mjs"]}.
import { chmod, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const outfile = join(root, "dist-mcp/cli.mjs");

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["src/mcp/cli.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // ws is CommonJS and require()s Node built-ins; its optional native addons stay unresolved (it falls back without them).
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __vixiCreateRequire } from "node:module";\nconst require = __vixiCreateRequire(import.meta.url);',
  },
  define: { __VIXI_MCP_VERSION__: JSON.stringify(pkg.version) },
  legalComments: "none",
  logLevel: "warning",
});
await chmod(outfile, 0o755);
console.log(`built ${outfile}`);
