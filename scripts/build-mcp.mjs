// Bundles the stdio MCP server (src/mcp) into dist-mcp/cli.mjs: one file, no runtime dependencies.
//   node scripts/build-mcp.mjs
// Register it with any MCP client as {command: "node", args: ["<abs>/dist-mcp/cli.mjs"]}.
import { chmod, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const outfile = join(root, "dist-mcp/cli.mjs");
// ws (MIT) is bundled: its license travels with the file.
const wsLicense = (await readFile(join(root, "node_modules/ws/LICENSE"), "utf8")).trim();

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["src/mcp/cli.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // ws is CommonJS and require()s Node built-ins; its optional native addons stay unresolved (it falls back without them).
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    js: [
      "#!/usr/bin/env node",
      `/*! vixi-chrome ${pkg.version} | LicenseRef-MITNC-1.0 | bundles ws (https://github.com/websockets/ws):\n${wsLicense}\n*/`,
      'import { createRequire as __vixiCreateRequire } from "node:module";',
      "const require = __vixiCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  define: { __VIXI_MCP_VERSION__: JSON.stringify(pkg.version) },
  legalComments: "none",
  logLevel: "warning",
});
await chmod(outfile, 0o755);
console.log(`built ${outfile}`);
