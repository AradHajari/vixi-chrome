// Per-step cost and speed: each tool reads the same public pages in its own fresh, signed-out headless Chromium.
//   npm run bench:pages            (writes bench/results/pages.json)
// vixi-chrome runs the built extension in Playwright's Chromium, paired with the MCP server in process (e2e/harness.ts),
// so nothing touches a real browser profile. Every tool gets the same settle time before it reads.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { root, startSite, startVixi, textOf, type Result } from "../e2e/harness";
// @ts-expect-error plain ESM helpers shared with bench/schema.mjs
import { connect } from "./mcp-client.mjs";
// @ts-expect-error plain ESM helpers shared with bench/schema.mjs
import { resultTokens } from "./tokens.mjs";

const PAGES = [
  "https://en.wikipedia.org/wiki/Web_browser",
  "https://news.ycombinator.com/",
  "https://github.com/microsoft/playwright-mcp",
  "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/form",
  "https://www.bbc.com/news",
];
const SETTLE_MS = 2500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timed = async <T>(f: () => Promise<T>) => {
  const t = performance.now();
  const v = await f();
  return [v, Math.round(performance.now() - t)] as const;
};

type Mcp = { call: (n: string, a?: object) => Promise<Result>; close: () => void };
type Row = {
  tool: string;
  page: string;
  tokens: number;
  fullTokens?: number;
  truncated?: boolean;
  error?: string;
};
type Speed = {
  tool: string;
  openMs: number;
  snapshotMs: number;
  typeMs: number;
  clickMs: number;
  /** Tokens of the four results together (some tools attach a snapshot to every action). */
  tokens: number;
};

let vixi: Awaited<ReturnType<typeof startVixi>>;
let site: Awaited<ReturnType<typeof startSite>>;
const others: Record<string, Mcp> = {};

beforeAll(async () => {
  site = await startSite();
  vixi = await startVixi();
  others["@playwright/mcp@0.0.88"] = await connect("npx", [
    "-y",
    "@playwright/mcp@0.0.88",
    "--headless",
    "--isolated",
  ]);
  others["chrome-devtools-mcp@1.17.0"] = await connect("npx", [
    "-y",
    "chrome-devtools-mcp@1.17.0",
    "--headless",
    "--isolated",
  ]);
});
afterAll(async () => {
  for (const c of Object.values(others)) c.close();
  await vixi?.close();
  await site?.close();
});

const rows: Row[] = [];
const speed: Speed[] = [];

it("reads the same pages with each tool's default snapshot", async () => {
  for (const page of PAGES) {
    const opened = JSON.parse(textOf(await vixi.ok("chrome_open", { url: page }))) as {
      tab: string;
    };
    await sleep(SETTLE_MS);
    const compact = await vixi.call("chrome_snapshot", { tab: opened.tab });
    const full = await vixi.call("chrome_snapshot", {
      tab: opened.tab,
      interactiveOnly: false,
      max_chars: 2_000_000,
    });
    rows.push({
      tool: "vixi-chrome",
      page,
      tokens: resultTokens(compact),
      fullTokens: resultTokens(full),
      truncated: /"truncated":true/.test(textOf(compact)),
      ...(compact.isError ? { error: textOf(compact).slice(0, 200) } : {}),
    });
    await vixi.ok("chrome_close", { tab: opened.tab });

    const pw = others["@playwright/mcp@0.0.88"]!;
    await pw.call("browser_navigate", { url: page });
    await sleep(SETTLE_MS);
    const pws = await pw.call("browser_snapshot", {});
    rows.push({
      tool: "@playwright/mcp@0.0.88",
      page,
      tokens: resultTokens(pws),
      ...(pws.isError ? { error: textOf(pws).slice(0, 200) } : {}),
    });

    const cd = others["chrome-devtools-mcp@1.17.0"]!;
    await cd.call("navigate_page", { pageId: 1, url: page, type: "url" });
    await sleep(SETTLE_MS);
    const cds = await cd.call("take_snapshot", { pageId: 1 });
    rows.push({
      tool: "chrome-devtools-mcp@1.17.0",
      page,
      tokens: resultTokens(cds),
      ...(cds.isError ? { error: textOf(cds).slice(0, 200) } : {}),
    });
  }
  expect(rows.filter((r) => r.error && r.tool === "vixi-chrome")).toEqual([]);
});

it("times open, snapshot, type and click on a local form", async () => {
  const url = `${site.origin}/form`;
  for (let run = 0; run < 3; run++) {
    const ok = (r: Result) => {
      if (r.isError) throw new Error(textOf(r));
      return r;
    };
    const [opened, openMs] = await timed(() => vixi.ok("chrome_open", { url }));
    const tab = (JSON.parse(textOf(opened)) as { tab: string }).tab;
    const [snap, snapshotMs] = await timed(() => vixi.ok("chrome_snapshot", { tab }));
    const ref = (text: string, label: string) =>
      new RegExp(`${label}[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(text)?.[1];
    const [typed, typeMs] = await timed(() =>
      vixi.ok("chrome_act", {
        tab,
        kind: "type",
        ref: ref(textOf(snap), 'textbox "Name"'),
        text: "Ada",
      }),
    );
    const [clicked, clickMs] = await timed(() =>
      vixi.ok("chrome_act", { tab, kind: "click", ref: ref(textOf(snap), 'button "Greet"') }),
    );
    const vt = [opened, snap, typed, clicked].reduce((n, r) => n + resultTokens(r), 0);
    speed.push({ tool: "vixi-chrome", openMs, snapshotMs, typeMs, clickMs, tokens: vt });
    await vixi.ok("chrome_close", { tab });

    const pw = others["@playwright/mcp@0.0.88"]!;
    // Playwright MCP sends only what changed when it snapshots an unchanged page; a blank page in between keeps each run
    // a full first read, like vixi-chrome's fresh tab. Not timed.
    await pw.call("browser_navigate", { url: "about:blank" });
    await pw.call("browser_snapshot", {});
    const [nav, pwOpen] = await timed(async () => ok(await pw.call("browser_navigate", { url })));
    const [pwSnap, pwSnapMs] = await timed(async () => ok(await pw.call("browser_snapshot", {})));
    const pwRefs = {
      name: ref(textOf(pwSnap), 'textbox "Name"'),
      greet: ref(textOf(pwSnap), 'button "Greet"'),
    };
    const [pwTyped, pwType] = await timed(async () =>
      ok(await pw.call("browser_type", { element: "Name", target: pwRefs.name, text: "Ada" })),
    );
    const [pwClicked, pwClick] = await timed(async () =>
      ok(await pw.call("browser_click", { element: "Greet", target: pwRefs.greet })),
    );
    const pt = [nav, pwSnap, pwTyped, pwClicked].reduce((n, r) => n + resultTokens(r), 0);
    speed.push({
      tool: "@playwright/mcp@0.0.88",
      openMs: pwOpen,
      snapshotMs: pwSnapMs,
      typeMs: pwType,
      clickMs: pwClick,
      tokens: pt,
    });
  }
  const out = join(root, "bench/results");
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, "pages.json"),
    JSON.stringify({ date: new Date().toISOString(), settleMs: SETTLE_MS, rows, speed }, null, 2) +
      "\n",
  );
  console.table(rows.map((r) => ({ ...r, page: new URL(r.page).host })));
  console.table(speed);
});
