// Starts the built extension in Playwright's Chromium, paired with an in-process MCP server, plus a local fixture site.
// Shared by the end-to-end tests and the benchmarks.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "../src/mcp/server";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const fixtures = join(root, "e2e/fixtures");

export type Result = {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
};
export const textOf = (r: Result) => r.content.find((c) => c.type === "text")?.text ?? "";

export const until = async (f: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
};

/** How long a page whose address ends with `slow` keeps loading after its content has arrived. */
export const SLOW_MS = 3000;

/** A local site serving the fixture pages (localhost, so it is never the paired server's own origin). */
export async function startSite() {
  const site = createHttpServer((req, res) => {
    const name = (req.url ?? "/").split("?")[0]!.replace(/^\/+/, "") || "form";
    // A server that says no, after a moment.
    if (name === "refuse") return void setTimeout(() => res.writeHead(422).end("{}"), 300);
    if (!/^[a-z-]+$/.test(name)) return void res.writeHead(404).end("not found");
    try {
      const body = readFileSync(join(fixtures, `${name}.html`));
      res.writeHead(200, { "content-type": "text/html" }).write(body);
      if (/[?&]slow$/.test(req.url ?? "")) setTimeout(() => res.end(), SLOW_MS);
      else res.end();
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  return {
    origin: `http://localhost:${(site.address() as { port: number }).port}`,
    close: () => new Promise((r) => site.close(r)),
  };
}

export async function startVixi(env: Record<string, string> = {}) {
  const work = mkdtempSync(join(tmpdir(), "vixi-e2e-"));
  const dist = join(work, "dist");
  execFileSync(process.execPath, [join(root, "scripts/build.mjs"), `--outdir=${dist}`], {
    stdio: "ignore",
  });
  process.env.VIXI_CHROME_UPLOAD_ROOTS = fixtures;
  const srv = createServer({
    env: { ...env, VIXI_CHROME_HOME: join(work, "home") },
    port: 0,
    distPath: dist,
  });
  await srv.start();
  const ctx = await chromium.launchPersistentContext(join(work, "profile"), {
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--hide-scrollbars"],
    viewport: null, // the window's own, as for a user: an emulated one can be larger than what is drawn
    // A Retina-like pixel ratio, natively (not emulated): screenshots must not make the page change it.
    args: [
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      "--force-device-scale-factor=2",
      "--window-size=1280,860",
    ],
  });
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  let ids = 0;
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await srv.handle({
      jsonrpc: "2.0",
      id: ++ids,
      method: "tools/call",
      params: { name, arguments: args },
    }))!.result as Result;
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}`);
    return r;
  };

  // Pair the way the popup does, with a code from chrome_connect.
  const { code } = JSON.parse(textOf(await ok("chrome_connect"))) as { code: string };
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  await popup.evaluate(
    ([server, c]) => chrome.runtime.sendMessage({ type: "pair", server, code: c }),
    [srv.bridge.origin, code] as const,
  );
  await popup.close();
  await until(async () => srv.bridge.devices().some((d) => d.online));

  return {
    srv,
    ctx,
    worker,
    dist,
    call,
    ok,
    async close() {
      await ctx.close();
      await srv.close();
      rmSync(work, { recursive: true, force: true });
    },
  };
}
