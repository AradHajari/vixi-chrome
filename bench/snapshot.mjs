// Per-step cost: tokens of one page read with each tool's default snapshot, on the same public pages, back to back.
//   node bench/snapshot.mjs [--json]
// vixi-chrome needs a paired, running Chrome (it reads the user's real browser, so signed-in pages can be larger);
// the others launch their own headless Chromium. Every tool gets the same settle time before reading.
import { fileURLToPath } from "node:url";
import { connect } from "./mcp-client.mjs";
import { resultTokens } from "./tokens.mjs";

const PAGES = [
  "https://en.wikipedia.org/wiki/Web_browser",
  "https://news.ycombinator.com/",
  "https://github.com/microsoft/playwright-mcp",
  "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/form",
  "https://www.bbc.com/news",
];
const SETTLE_MS = 2500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = fileURLToPath(new URL("../dist-mcp/cli.mjs", import.meta.url));
const text = (r) => r?.content?.find((c) => c.type === "text")?.text ?? "";

const TOOLS = [
  {
    name: "vixi-chrome",
    start: () => connect(process.execPath, [cli]),
    async read(c, url) {
      const opened = JSON.parse(text(await c.call("chrome_open", { url })));
      const tab = Number(opened.tabId ?? opened.tab);
      if (!Number.isInteger(tab)) throw new Error(`chrome_open gave no tab id: ${JSON.stringify(opened)}`);
      await sleep(SETTLE_MS);
      const compact = await c.call("chrome_snapshot", { tab });
      const full = await c.call("chrome_snapshot", { tab, interactiveOnly: false });
      await c.call("chrome_close", { tab });
      return { default: resultTokens(compact), full: resultTokens(full), error: compact.isError ? text(compact) : undefined };
    },
  },
  {
    name: "@playwright/mcp@0.0.88",
    start: () => connect("npx", ["-y", "@playwright/mcp@0.0.88", "--headless", "--isolated"]),
    async read(c, url) {
      const nav = await c.call("browser_navigate", { url });
      await sleep(SETTLE_MS);
      const snap = await c.call("browser_snapshot", {});
      return { default: resultTokens(snap), navigate: resultTokens(nav) };
    },
  },
  {
    name: "chrome-devtools-mcp@1.17.0",
    start: () => connect("npx", ["-y", "chrome-devtools-mcp@1.17.0", "--headless", "--isolated"]),
    async read(c, url) {
      const nav = await c.call("new_page", { url });
      await sleep(SETTLE_MS);
      const snap = await c.call("take_snapshot", {});
      return { default: resultTokens(snap), navigate: resultTokens(nav) };
    },
  },
];

const rows = [];
for (const t of TOOLS) {
  let c;
  try {
    c = await t.start();
  } catch (e) {
    rows.push({ tool: t.name, error: e.message });
    continue;
  }
  for (const url of PAGES) {
    try {
      rows.push({ tool: t.name, page: new URL(url).hostname, ...(await t.read(c, url)) });
    } catch (e) {
      rows.push({ tool: t.name, page: new URL(url).hostname, error: e.message });
    }
  }
  c.close();
}
if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 2));
else console.table(rows);
process.exit(0);
