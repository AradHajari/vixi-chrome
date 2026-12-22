// Fixed per-session cost: tokens every request pays for a server's tool list (+ instructions).
//   node bench/schema.mjs [--json]
// Competitors are pinned so a rerun measures the same thing; bump the pins deliberately.
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./mcp-client.mjs";
import { toolListTokens } from "./tokens.mjs";

const cli = fileURLToPath(new URL("../dist-mcp/cli.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "vixi-chrome-bench-"));

export const SERVERS = [
  {
    name: "vixi-chrome (this repo)",
    command: process.execPath,
    args: [cli],
    // In this process: the daemon it would start otherwise outlives the benchmark.
    env: { VIXI_CHROME_HOME: home, VIXI_CHROME_INPROCESS: "1" },
  },
  {
    name: "@playwright/mcp@0.0.88",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.88", "--headless"],
  },
  {
    name: "chrome-devtools-mcp@1.17.0",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@1.17.0", "--headless"],
  },
  { name: "@browsermcp/mcp@2.5.0", command: "npx", args: ["-y", "@browsermcp/mcp@2.5.0"] },
];

const rows = [];
for (const s of SERVERS) {
  try {
    const c = await connect(s.command, s.args, { env: s.env ?? {} });
    const tools = await c.listTools();
    rows.push({
      server: s.name,
      tools: tools.length,
      tokens: toolListTokens(tools, c.init.instructions ?? ""),
      annotated: tools.filter((t) => t.annotations).length,
    });
    c.close();
  } catch (e) {
    rows.push({ server: s.name, error: e.message });
  }
}
if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 2));
else console.table(rows);
process.exit(0);
