// The built extension in a real Chromium, paired with the real MCP server over the real socket, driving local pages.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, type Worker, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createServer } from "../src/mcp/server";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixtures = join(root, "e2e/fixtures");
const work = mkdtempSync(join(tmpdir(), "vixi-e2e-"));
const dist = join(work, "dist");

type Result = { content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean };
let srv: ReturnType<typeof createServer>;
let ctx: BrowserContext;
let worker: Worker;
let site: Server;
let siteOrigin = "";
let ids = 0;

const call = async (name: string, args: Record<string, unknown> = {}) =>
  (await srv.handle({ jsonrpc: "2.0", id: ++ids, method: "tools/call", params: { name, arguments: args } }))!
    .result as Result;
const textOf = (r: Result) => r.content.find((c) => c.type === "text")?.text ?? "";
const ok = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call(name, args);
  if (r.isError) throw new Error(`${name} failed: ${textOf(r)}`);
  return r;
};
const until = async (f: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
};

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, "scripts/build.mjs"), `--outdir=${dist}`], { stdio: "ignore" });
  site = createHttpServer((req, res) => {
    const file = req.url === "/" || req.url === "/form" ? "form.html" : null;
    if (!file) return void res.writeHead(404).end("not found");
    res.writeHead(200, { "content-type": "text/html" }).end(readFileSync(join(fixtures, file)));
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteOrigin = `http://localhost:${(site.address() as { port: number }).port}`;

  process.env.VIXI_CHROME_UPLOAD_ROOTS = fixtures;
  srv = createServer({ env: { VIXI_CHROME_HOME: join(work, "home") }, port: 0, distPath: dist });
  await srv.start();

  ctx = await chromium.launchPersistentContext(join(work, "profile"), {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  });
  worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  const id = new URL(worker.url()).host;

  // Pair the way the popup does, with a code from chrome_connect.
  const { code } = JSON.parse(textOf(await ok("chrome_connect"))) as { code: string };
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.evaluate(
    ([server, c]) => chrome.runtime.sendMessage({ type: "pair", server, code: c }),
    [srv.bridge.origin, code] as const,
  );
  await popup.close();
  await until(async () => srv.bridge.devices().some((d) => d.online));
});

afterAll(async () => {
  await ctx?.close();
  await srv?.close();
  await new Promise((r) => site?.close(r));
  rmSync(work, { recursive: true, force: true });
});

describe("a real browser", () => {
  it("pins the server's key at pairing", async () => {
    const paired = (await worker.evaluate(() => chrome.storage.local.get("paired"))) as {
      paired: { serverKey?: { crv: string } };
    };
    expect(paired.paired.serverKey?.crv).toBe("P-256");
  });

  it("opens, reads, types, clicks, waits and reads back", async () => {
    const opened = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/form` }))) as { tab: string };
    const tab = opened.tab;
    const snap = textOf(await ok("chrome_snapshot", { tab }));
    const ref = (label: string) => new RegExp(`${label}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snap)?.[1];
    expect(ref("textbox \"Name\"")).toBeTruthy();
    expect(snap).not.toContain("4242424242424242");

    await ok("chrome_act", { kind: "type", ref: ref("textbox \"Name\""), text: "Ada" });
    await ok("chrome_act", { kind: "click", ref: ref("button \"Greet\"") });
    await ok("chrome_wait", { text: "Hello, Ada" });
    // No tab: the current tab is the one just used, not whatever else is open.
    expect(textOf(await ok("chrome_read", { kind: "text" }))).toContain("Hello, Ada");

    const logs = textOf(await ok("chrome_devtools", { kind: "console", contains: "greeted" }));
    expect(logs).toContain("greeted Ada");
    expect(textOf(await ok("chrome_devtools", { kind: "errors" }))).toContain("missing.json");
    expect(textOf(await ok("chrome_evaluate", { expression: "document.title" }))).toContain("Fixture form");

    const batch = textOf(
      await ok("chrome_batch", {
        steps: [
          { tool: "type", args: { selector: "#name", text: "Grace" } },
          { tool: "click", args: { selector: "#greet" } },
          { tool: "wait", args: { text: "Hello, Grace" } },
        ],
        snapshot: true,
      }),
    );
    expect(batch).toContain('"ok":true');
    expect(batch).toMatch(/\n- /); // the outline, printed raw

    const shot = await ok("chrome_screenshot");
    expect(shot.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });

    await ok("chrome_act", { kind: "upload", selector: "#file", paths: [join(fixtures, "report.txt")] });
    await ok("chrome_wait", { text: "picked report.txt" });
    await ok("chrome_close", { tab });
  });

  it("refuses what it must refuse", async () => {
    const own = await call("chrome_open", { url: `${srv.bridge.origin}/pair` });
    expect(own.isError).toBe(true);
    expect(textOf(own)).toContain("blocked_url");
    const meta = await call("chrome_open", { url: "http://169.254.169.254/latest/meta-data" });
    expect(textOf(meta)).toContain("blocked_url");
    const file = await call("chrome_open", { url: "file:///etc/passwd" });
    expect(file.isError).toBe(true);
    const secret = join(fixtures, ".secret");
    writeFileSync(secret, "x");
    try {
      const up = await call("chrome_act", { kind: "upload", selector: "#file", paths: [secret] });
      expect(textOf(up)).toMatch(/hidden files/);
    } finally {
      rmSync(secret, { force: true });
    }
    const evalInBatch = await call("chrome_batch", { steps: [{ tool: "evaluate", args: { expression: "1" } }] });
    expect(textOf(evalInBatch)).toMatch(/Not allowed in a batch/);
  });

  it("gives a process squatting the port neither the token nor control", async () => {
    const port = srv.bridge.port;
    const token = JSON.stringify(
      await worker.evaluate(() => chrome.storage.local.get("paired")),
    ).match(/"token":"([^"]+)"/)![1]!;
    await srv.close();
    const seen: string[] = [];
    const squatter = new WebSocketServer({ host: "127.0.0.1", port, handleProtocols: (p) => [...p][0] ?? false });
    squatter.on("connection", (ws, req) => {
      seen.push(String(req.headers["sec-websocket-protocol"]));
      ws.on("message", (d) => seen.push(d.toString()));
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "auth.hello", params: { sig: "forged" } }));
      // Then try to drive the browser anyway.
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tool.invoke", params: { call_id: "x", tool: "browser.tabs", args: {} } }));
    });
    try {
      await until(async () => seen.length > 0, 60_000);
      await new Promise((r) => setTimeout(r, 1500));
      expect(seen.join("\n")).not.toContain(token);
      expect(seen.join("\n")).not.toContain('"call_id":"x"'); // no answer to its tool call
      // And it could not unpair the browser.
      const still = (await worker.evaluate(() => chrome.storage.local.get("paired"))) as { paired?: unknown };
      expect(still.paired).toBeTruthy();
    } finally {
      await new Promise((r) => squatter.close(r));
    }
  });
});
