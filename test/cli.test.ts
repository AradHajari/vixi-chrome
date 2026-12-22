// The command people type, as a real process: it starts the shared daemon, reports on it, and stops it.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DeviceStore } from "../src/mcp/store";

const dir = mkdtempSync(join(tmpdir(), "vixi-cli-"));
const home = join(dir, "home");
const cli = join(dir, "cli.mjs");
let port = 0;

const run = (args: string[], input?: string) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const env = { ...process.env, VIXI_CHROME_HOME: home, VIXI_CHROME_PORT: String(port) };
    const child = execFile(process.execPath, [cli, ...args], { env, timeout: 15_000 }, (e, out) =>
      resolve({ code: e ? Number(e.code ?? 1) : 0, out }),
    );
    child.stdin!.end(input);
  });

beforeAll(async () => {
  await build({
    entryPoints: [fileURLToPath(new URL("../src/mcp/cli.ts", import.meta.url))],
    outfile: cli,
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    external: ["bufferutil", "utf-8-validate"],
    logLevel: "error",
  });
  port = await new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = s.address() as { port: number };
      s.close(() => resolve(free));
    });
  });
});

afterAll(async () => {
  await run(["stop"]);
  rmSync(dir, { recursive: true, force: true });
});

it("starts the daemon from an MCP session, keeps it, unpairs a browser and stops it", async () => {
  expect((await run(["status"])).out).toMatch(/^vixi-chrome .+\ndaemon: not running\nno paired/);

  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "chrome_status", arguments: {} },
  };
  const session = await run([], `${JSON.stringify(request)}\n`);
  expect(JSON.parse(session.out)).toMatchObject({ id: 1, result: { content: [{ type: "text" }] } });
  // The session is over; the daemon it started is not.
  expect((await run(["status"])).out).toContain(`port ${port}`);

  const { deviceId } = new DeviceStore(home).add(
    { label: "Test Chrome", browser: "chrome" },
    true,
  ).device;
  expect((await run(["status"])).out).toContain(deviceId);
  expect((await run(["unpair", "nobody"])).code).toBe(1);
  expect((await run(["unpair", "Test Chrome"])).out).toContain("unpaired Test Chrome");
  expect((await run(["status"])).out).toContain("no paired browsers");

  expect((await run(["stop"])).out).toContain("daemon stopped");
  expect(existsSync(join(home, "bridge.json"))).toBe(false);
}, 30_000);

it("prints its commands for help or a command it does not know, instead of waiting for MCP input", async () => {
  expect(await run(["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("unpair") });
  expect(await run(["pair"])).toMatchObject({ code: 1, out: expect.stringContaining("unpair") });
});
