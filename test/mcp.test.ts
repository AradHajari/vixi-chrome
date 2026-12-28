import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { PassThrough } from "node:stream";
import { serveStdio } from "../src/mcp/mcp";
import type { DeviceView } from "../src/mcp/bridge";
import { UNPAIR, VERSION, createServer, isOlder } from "../src/mcp/server";
import { DeviceStore } from "../src/mcp/store";
import { briefSteps } from "../src/mcp/steps";
import { type Asked, resolve } from "../src/mcp/route";

type Json = Record<string, any>;

const modeOf = (path: string) => statSync(path).mode & 0o777;
/** For its owner only. Windows has no such modes: there the folder of the user is what protects it. */
const PRIVATE = process.platform === "win32" ? 0o666 : 0o600;

let home: string;
let srv: ReturnType<typeof createServer>;
let sockets: WebSocket[] = [];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "vixi-mcp-"));
  srv = createServer({ env: { VIXI_CHROME_HOME: home }, port: 0, distPath: "/x/dist" });
  await srv.start();
});

afterEach(async () => {
  for (const s of sockets) s.terminate();
  sockets = [];
  await srv.close();
  rmSync(home, { recursive: true, force: true });
});

let ids = 0;
const callTool = async (name: string, args: Json = {}) =>
  (await srv.handle({
    jsonrpc: "2.0",
    id: ++ids,
    method: "tools/call",
    params: { name, arguments: args },
  }))!.result as { content: Json[]; isError?: boolean };

const pair = async (code: string) =>
  fetch(`${srv.bridge.origin}/api/browser-extension/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      label: "Chrome on macOS",
      browser: "chrome",
      extensionVersion: "1.0.0",
    }),
  });

const mintCode = async () =>
  JSON.parse((await callTool("chrome_connect")).content[0]!.text).code as string;

/** A fake extension: registers, publishes tabs (once `isReady`) and answers tool.invoke with `answer`. */
const connectExtension = (
  token: string,
  answer: (p: Json) => Json,
  port = srv.bridge.port,
  { run, isReady }: { run?: string; isReady?: Promise<void> } = {},
) =>
  new Promise<{ ws: WebSocket; invokes: Json[]; closed: Promise<number> }>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser-extension`, [
      "vixi-browser-2",
      `n.${randomBytes(18).toString("base64url")}`,
    ]);
    sockets.push(ws);
    const invokes: Json[] = [];
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("error", reject);
    ws.on("unexpected-response", () => reject(new Error("unexpected response")));
    const register = () =>
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "b1",
          method: "node.register",
          params: {
            deviceId: "x",
            label: "Work Chrome",
            browser: "chrome",
            extensionVersion: "1.2.3",
            tools: ["browser.snapshot", "browser.look"],
          },
        }),
      );
    ws.on("open", () => expect(ws.protocol).toBe("vixi-browser-2"));
    ws.on("message", async (raw) => {
      const m = JSON.parse(raw.toString()) as Json;
      // The signed handshake (the extension checks the signature; see handshake.test.ts), then the token.
      if (m.method === "auth.hello")
        ws.send(
          JSON.stringify({ jsonrpc: "2.0", id: "a1", method: "auth.login", params: { token } }),
        );
      else if (m.id === "a1") register();
      else if (m.id === "b1") {
        expect(m.result).toEqual({ ok: true });
        await isReady;
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "tabs.update",
            params: {
              ...(run ? { run } : {}),
              tabs: [{ tabId: 7, title: "Docs", url: "https://docs.example/", active: true }],
            },
          }),
        );
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: "b2", method: "node.ping", params: {} }));
      } else if (m.id === "b2") {
        expect(m.result).toEqual({ ok: true });
        resolve({ ws, invokes, closed });
      } else if (m.method === "tool.invoke") {
        invokes.push(m.params);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: m.id,
            result: { call_id: m.params.call_id, ...answer(m.params) },
          }),
        );
      }
    });
    closed.then((code) => reject(new Error(`closed ${code}`)));
  });

describe("vixi-chrome MCP bridge", () => {
  it("pairs once, connects the extension and round-trips chrome_snapshot", async () => {
    const code = await mintCode();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const page = await (await fetch(`${srv.bridge.origin}/pair?code=${code}`)).text();
    expect(page).toContain('name="vixi-browser-pair"');
    // A made-up code offers nothing: any page could open such a link to pop the extension's pairing prompt.
    const made = await (await fetch(`${srv.bridge.origin}/pair?code=AAAA-BBBB`)).text();
    expect(made).not.toContain('name="vixi-browser-pair"');
    expect(page).toContain(`&quot;server&quot;:&quot;${srv.bridge.origin}&quot;`);

    const res = await pair(code.toLowerCase().replace("-", ""));
    expect(res.status).toBe(200);
    const { deviceId, token } = (await res.json()) as { deviceId: string; token: string };
    expect((await pair(code)).status).toBe(403);

    const stored = srv.store.read();
    expect(stored.defaultDeviceId).toBe(deviceId);
    expect(stored.devices[0]!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(modeOf(join(home, "tokens.json"))).toBe(PRIVATE);

    const ext = await connectExtension(token, (p) =>
      p.tool === "browser.snapshot"
        ? {
            ok: true,
            result: { url: "https://docs.example/", snapshot: "- button [ref=e1]" },
            truncated: false,
          }
        : p.tool === "browser.batch"
          ? { ok: true, result: { ok: true, snapshot: { snapshot: "- button [ref=e1]" } } }
          : {
              ok: false,
              result: { error: { code: "no_tab", message: "no tab 99" } },
              truncated: false,
            },
    );

    const snap = await callTool("chrome_snapshot", { tab: "docs", interactiveOnly: true });
    expect(snap.isError).toBeUndefined();
    expect(snap.content[0]!.text).toContain("- button [ref=e1]");
    expect(ext.invokes[0]).toMatchObject({
      tool: "browser.snapshot",
      args: { tab: 7, interactiveOnly: true },
      timeout_s: 60,
    });

    await callTool("chrome_snapshot", { tab: "docs" });
    expect(ext.invokes[1]).toMatchObject({ args: { tab: 7, interactiveOnly: true } });
    await callTool("chrome_snapshot", { tab: "docs", interactiveOnly: false });
    expect(ext.invokes[2]).toMatchObject({ args: { tab: 7, interactiveOnly: false } });
    await callTool("chrome_batch", {
      tab: "docs",
      steps: [{ tool: "click", args: { ref: "e1" } }],
      snapshot: true,
    });
    expect(ext.invokes[3]).toMatchObject({
      tool: "browser.batch",
      args: { tab: 7, snapshot: true, interactiveOnly: true },
    });

    const failed = await callTool("chrome_evaluate", { expression: "1", tab: 99 });
    expect(failed).toEqual({
      content: [{ type: "text", text: "no_tab: no tab 99" }],
      isError: true,
    });

    const status = JSON.parse((await callTool("chrome_status")).content[0]!.text);
    expect(status.devices[0]).toMatchObject({
      label: "Work Chrome",
      online: true,
      default: true,
      extensionVersion: "1.2.3",
    });
  });

  it("answers a batch with what the model does not know yet", () => {
    const step = (tool: string, args: Json, result: Json) => [
      { tool, args },
      { tool, ok: true, result },
    ];
    const pairs = [
      step("browser.press", { key: "Tab" }, { pressed: true }),
      step("browser.click", { x: 5, y: 9 }, { clicked: true, hit: "canvas#grid" }),
      step(
        "browser.mouse",
        { action: "up", x: 5, y: 9 },
        { ok: true, action: "up", x: 5, y: 9, buttons: 0 },
      ),
      step("browser.form_input", { ref: "e4", value: "12" }, { set: true, value: "12.00" }),
      step(
        "browser.drag",
        { from: { x: 1, y: 1 }, dx: 9 },
        { dragged: true, mode: "pointer", from: { x: 1, y: 1 }, to: { x: 10, y: 1 } },
      ),
      step("browser.wait", { ms: 300 }, { waited_ms: 301 }),
    ];
    const failed = {
      tool: "browser.click",
      ok: false,
      error: { code: "covered", message: "covered by div" },
    };
    expect(
      briefSteps(
        pairs.map((p) => p[0]!),
        [...pairs.map((p) => p[1]!), failed],
      ),
    ).toEqual([
      "press",
      { click: { hit: "canvas#grid" } },
      "mouse",
      { form_input: { value: "12.00" } }, // not what was asked for: the page changed it
      { drag: { to: { x: 10, y: 1 } } },
      "wait",
      { click: { error: failed.error } },
    ]);
  });

  it("keeps batches to plain steps, prints their snapshot raw, and annotates every tool", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const ext = await connectExtension(token, () => ({
      ok: true,
      result: {
        ok: true,
        tab: "7",
        results: [{ tool: "browser.click", ok: true }],
        snapshot: {
          tab: "7",
          url: "https://docs.example/",
          snapshot: '- button "Go" [ref=e1]',
          truncated: true,
        },
      },
      truncated: false,
    }));

    for (const tool of ["evaluate", "browser.evaluate", "upload", "storage", "close"]) {
      const r = await callTool("chrome_batch", { steps: [{ tool, args: {} }] });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/Not allowed in a batch/);
    }
    expect(ext.invokes).toHaveLength(0);

    const ok = await callTool("chrome_batch", {
      tab: "7",
      steps: [{ tool: "browser.click", args: { ref: "e1" } }],
      snapshot: true,
    });
    expect(ext.invokes[0]!.args.steps).toEqual([{ tool: "browser.click", args: { ref: "e1" } }]);
    // The outline is printed as text, not as an escaped JSON string, and its truncation is still reported.
    expect(ok.content[0]!.text).toContain('\n\n- button "Go" [ref=e1]');
    expect(ok.content[0]!.text).toContain('"truncated":true');

    // Step args mean what they mean in chrome_act / chrome_snapshot / chrome_read.
    await callTool("chrome_batch", {
      steps: [
        { tool: "drag", args: { ref: "e1", to: { ref: "e2" } } },
        { tool: "snapshot", args: {} },
        { tool: "find", args: { query: "Sign in" } },
        { tool: "fill", args: { fields: [{ name: "Tags", values: ["A", "B"] }] } },
        { tool: "fill", args: { ref: "f6:e1", value: "SAVE20" } },
      ],
    });
    const typo = await callTool("chrome_batch", {
      steps: [
        { tool: "click", args: { name: "Go" } },
        { tool: "type", args: { name: "Email", value: "a@b.co" } },
        { tool: "wait", args: { for: "Done" } },
      ],
    });
    expect(typo.content[0]!.text).toMatch(/^Step 3 \(wait\): Unknown argument: for\. /);
    for (const [step, problem] of [
      [{ tool: "mouse", args: { action: "move" } }, "Missing required argument: x, y"],
      [{ tool: "click", args: { kind: "type", ref: "e1" } }, "Unknown argument: kind"],
      [{ tool: "click", args: "e1" }, "args must be an object"],
    ] as const) {
      const wrong = await callTool("chrome_batch", { steps: [step] });
      expect(wrong.content[0]!.text).toContain(problem);
    }
    expect(ext.invokes).toHaveLength(2); // found before the first step ran
    expect(ext.invokes[1]!.args.steps).toEqual([
      { tool: "browser.drag", args: { from: { ref: "e1" }, to: { ref: "e2" } } },
      { tool: "browser.snapshot", args: { interactiveOnly: true } },
      { tool: "browser.find", args: { text: "Sign in" } },
      { tool: "browser.fill", args: { fields: [{ name: "Tags", value: ["A", "B"] }] } },
      { tool: "browser.fill", args: { fields: [{ ref: "f6:e1", value: "SAVE20" }] } },
    ]);

    // Models also write steps like these.
    await callTool("chrome_batch", {
      steps: [
        { kind: "type", ref: "e2", text: "Byron" },
        { tool: "chrome_act", args: { action: "click", ref: "e3" } },
        { tool: "drag", args: { ref: "e1", to: "f2:e2" } },
        { tool: "chrome_navigate", args: { action: "reload" } },
        { tool: "read" },
      ],
    });
    expect(ext.invokes[2]!.args.steps).toEqual([
      { tool: "browser.type", args: { ref: "e2", text: "Byron" } },
      { tool: "browser.click", args: { ref: "e3" } },
      { tool: "browser.drag", args: { from: { ref: "e1" }, to: { ref: "f2:e2" } } },
      { tool: "browser.navigate", args: { action: "reload" } },
      { tool: "browser.text", args: {} },
    ]);
    const nameless = await callTool("chrome_batch", { steps: [{ args: { ref: "e1" } }] });
    expect(nameless.content[0]!.text).toMatch(
      /^Every step needs its tool, one of: navigate, click/,
    );
    await callTool("chrome_act", { action: "click", ref: "e1", snapshot: true });
    expect(ext.invokes[3]).toMatchObject({
      tool: "browser.batch",
      args: { steps: [{ tool: "browser.click", args: { ref: "e1" } }], snapshot: true },
    });

    const listed = (await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }))!.result as {
      tools: Json[];
    };
    // Strict clients (Gemini, OpenAI-compatible adapters) reject a property without a type and an object without properties.
    const typed = (s: Json, at: string): void => {
      expect(typeof s.type, at).toBe("string");
      if (s.type === "object") {
        expect(Object.keys(s.properties ?? {}).length, at).toBeGreaterThan(0);
        for (const [k, v] of Object.entries(s.properties as Json)) typed(v as Json, `${at}.${k}`);
      }
      if (s.type === "array") typed(s.items, `${at}[]`);
    };
    for (const t of listed.tools) {
      expect(t.annotations, t.name).toBeDefined();
      expect(typeof t.annotations.readOnlyHint, t.name).toBe("boolean");
      for (const [k, v] of Object.entries(t.inputSchema.properties as Json))
        typed(v as Json, `${t.name}.${k}`);
    }
    const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
    expect(byName.chrome_snapshot.annotations.readOnlyHint).toBe(true);
    expect(byName.chrome_evaluate.annotations.destructiveHint).toBe(true);
  });

  it("fails a call cancelled before it starts at once, instead of leaving it pending", async () => {
    const res = await pair(await mintCode());
    const { deviceId, token } = (await res.json()) as { deviceId: string; token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    const ac = new AbortController();
    ac.abort();
    await expect(
      srv.bridge.invoke(deviceId, "browser.tabs", {}, 5_000, ac.signal),
    ).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(ext.invokes).toHaveLength(0);
    ext.ws.close();
    while (srv.bridge.devices().some((d) => d.online)) await new Promise((r) => setTimeout(r, 5));
    // Waiting for the browser to come back ends with the call, not 15 s later.
    const waiting = new AbortController();
    const start = Date.now();
    const wait = srv.bridge.waitForReturn(deviceId, waiting.signal);
    waiting.abort();
    await wait;
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("passes a client's cancellation on to the browser and sends no response", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const cancels: Json[] = [];
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    // This extension never answers chrome_handoff; record the tool.cancel it gets instead.
    ext.ws.removeAllListeners("message");
    ext.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as Json;
      if (m.method === "tool.invoke") ext.invokes.push(m.params);
      if (m.method === "tool.cancel") cancels.push(m.params);
    });
    const pending = srv.handle({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "chrome_handoff", arguments: { tab: "7", message: "Sign in" } },
    });
    while (!ext.invokes.length) await new Promise((r) => setTimeout(r, 5));
    await srv.handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 77 },
    });
    expect(await pending).toBeNull();
    while (!cancels.length) await new Promise((r) => setTimeout(r, 5));
    expect(cancels[0]!.call_id).toBe(ext.invokes[0]!.call_id);
  });

  it("does not start a call that was cancelled as it came in", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    const params = { name: "chrome_snapshot", arguments: { tab: "7" } };
    const pending = srv.handle({ jsonrpc: "2.0", id: 78, method: "tools/call", params });
    const cancel = { method: "notifications/cancelled", params: { requestId: 78 } };
    await srv.handle({ jsonrpc: "2.0", ...cancel });
    expect(await pending).toBeNull();
    expect(ext.invokes).toHaveLength(0);
  });

  it("after Chrome was started again, waits for its tabs and forgets the old ones", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const answer = () => ({ ok: true, result: { tab: "7" }, truncated: false });
    const { port } = srv.bridge;
    const first = await connectExtension(token, answer, port, { run: "1" });
    expect((await callTool("chrome_open", { url: "https://docs.example/" })).isError).toBeFalsy();
    expect((await callTool("chrome_snapshot")).isError).toBeFalsy();
    first.ws.close();
    // The server hears of it a little later than the browser.
    while (srv.bridge.devices().some((d) => d.online)) await new Promise((r) => setTimeout(r, 5));
    let ready = () => {};
    const isReady = new Promise<void>((resolve) => (ready = resolve));
    const second = connectExtension(token, answer, port, { run: "2", isReady });
    while (!srv.bridge.devices().some((d) => d.online)) await new Promise((r) => setTimeout(r, 5));
    const call = callTool("chrome_snapshot");
    await new Promise((r) => setTimeout(r, 50));
    ready();
    const { invokes } = await second;
    expect((await call).content[0]!.text).toMatch(/started again/);
    expect(invokes).toHaveLength(0);
  });

  it("waits for the browser of the session that has gone for a moment, also when another one is there", async () => {
    const answer = () => ({ ok: true, result: { tab: "7" }, truncated: false });
    const { port } = srv.bridge;
    const join = async () => {
      const paired = (await (await pair(await mintCode())).json()) as { token: string };
      return () => connectExtension(paired.token, answer, port, { run: "1" });
    };
    const [other, mine] = [await join(), await join()];
    const { invokes: elsewhere } = await other();
    const first = await mine();
    const { deviceId } = srv.bridge.devices().at(-1)!;
    await callTool("chrome_open", { url: "https://docs.example/", deviceId });
    first.ws.close();
    while (srv.bridge.devices().every((d) => d.online)) await new Promise((r) => setTimeout(r, 5));
    const calls = [callTool("chrome_snapshot"), callTool("chrome_tabs", { deviceId })];
    await new Promise((r) => setTimeout(r, 50));
    const { invokes } = await mine();
    for (const r of await Promise.all(calls)) expect(r.isError).toBeFalsy();
    expect(invokes.map((i) => i.tool).sort()).toEqual(["browser.snapshot", "browser.tabs"]);
    expect(elsewhere).toHaveLength(0);
  });

  it("does nothing in a tab before the browser has said which ones it has", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const never = connectExtension(token, () => ({ ok: true }), srv.bridge.port, {
      isReady: new Promise(() => undefined),
    });
    never.catch(() => undefined);
    while (!srv.bridge.devices().some((d) => d.online)) await new Promise((r) => setTimeout(r, 5));
    const r = await callTool("chrome_snapshot", { tab: 7 });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/^busy: .*Try again/);
  });

  it("refuses uploads outside the allowed folders before anything is sent", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    // A real file, so the refusal is the sandbox's and not a missing file's.
    const elsewhere = mkdtempSync(join(homedir(), "vixi-upload-test-"));
    const file = join(elsewhere, "report.txt");
    writeFileSync(file, "private");
    try {
      const r = await callTool("chrome_act", { kind: "upload", ref: "e1", paths: [file] });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toMatch(/outside/);
      expect(ext.invokes).toHaveLength(0);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses a kind the schema does not list, so no hidden tool is reachable", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    for (const kind of ["storage", "close", "downloads"]) {
      const r = await callTool("chrome_act", { kind });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toMatch(/Invalid kind/);
    }
    expect(ext.invokes).toHaveLength(0);
  });

  it("reports an argument the tool does not take or of the wrong type, instead of dropping it", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    const unknown = await callTool("chrome_screenshot", { selector: "#go" });
    expect(unknown.isError).toBe(true);
    expect(JSON.stringify(unknown.content)).toMatch(/Unknown argument: selector/);
    const wrongType = await callTool("chrome_screenshot", { fullPage: "yes" });
    expect(JSON.stringify(wrongType.content)).toMatch(/Invalid fullPage: expected a boolean/);
    const inherited = await callTool("chrome_screenshot", { constructor: "x" });
    expect(JSON.stringify(inherited.content)).toMatch(/Unknown argument: constructor/);
    // A tool that takes nothing ignores a key some adapters add to empty calls.
    expect((await callTool("chrome_status", { _dummy: true })).isError).toBeFalsy();
    expect(ext.invokes).toHaveLength(0);
  });

  it("forgets a closed tab at once, before the extension's next tab list", async () => {
    const res = await pair(await mintCode());
    const { deviceId, token } = (await res.json()) as { deviceId: string; token: string };
    await connectExtension(token, () => ({ ok: true, result: { closed: true }, truncated: false }));
    expect(srv.bridge.devices().find((d) => d.deviceId === deviceId)!.tabs).toHaveLength(1);
    expect((await callTool("chrome_close", { tab: "7" })).isError).toBeFalsy();
    expect(srv.bridge.devices().find((d) => d.deviceId === deviceId)!.tabs).toHaveLength(0);
  });

  it("rejects a close without a tab instead of closing a default one", async () => {
    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: {}, truncated: false }));
    const r = await callTool("chrome_close", {});
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toMatch(/Missing required argument: tab/);
    expect(ext.invokes).toHaveLength(0);
  });

  it("closes a bad token with 4401 and replaces an older connection with 4409", async () => {
    await expect(connectExtension("nope", () => ({ ok: true }))).rejects.toThrow("closed 4401");

    const res = await pair(await mintCode());
    const { token } = (await res.json()) as { token: string };
    const first = await connectExtension(token, () => ({
      ok: true,
      result: null,
      truncated: false,
    }));
    const firstClose = new Promise((r) => first.ws.on("close", (c) => r(c)));
    await connectExtension(token, () => ({ ok: true, result: null, truncated: false }));
    expect(await firstClose).toBe(4409);
  });

  it("unpairs through the daemon, closing the browser's socket as revoked", async () => {
    const res = await pair(await mintCode());
    const { deviceId, token } = (await res.json()) as { deviceId: string; token: string };
    const ext = await connectExtension(token, () => ({ ok: true, result: null, truncated: false }));
    const { token: secret } = JSON.parse(readFileSync(join(home, "bridge.json"), "utf8"));
    const r = await fetch(`${srv.bridge.origin}/mcp-rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ name: UNPAIR, arguments: { deviceIds: [deviceId] } }),
    });
    expect(await r.json()).toMatchObject({ ok: true });
    expect(await ext.closed).toBe(4401);
    expect(srv.store.read().devices).toHaveLength(0);
  });

  it("asks for chrome_connect when nothing is paired and locks codes after 10 bad tries", async () => {
    const r = await callTool("chrome_tabs");
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("chrome_connect");

    const code = await mintCode();
    for (let i = 0; i < 10; i++) expect((await pair("AAAA-AAAA")).status).toBe(403);
    expect((await pair(code)).status).toBe(403);
  });

  it("never picks a tab by text that matches more than one tab", () => {
    const devices = [
      {
        deviceId: "a",
        label: "Chrome",
        browser: "chrome",
        online: true,
        pairedAt: "",
        tabs: [
          { tabId: 1, title: "Inbox - Mail", url: "https://mail.example/", active: true },
          { tabId: 2, title: "Mail settings", url: "https://mail.example/settings", active: false },
        ],
      },
    ];
    expect(resolveTarget({ devices, defaultDeviceId: "a", tab: "mail" })).toEqual({
      error: 'Several open tabs match "mail" (1, 2). Pass the id of one, from chrome_tabs.',
    });
    expect(resolveTarget({ devices, defaultDeviceId: "a", tab: "settings" })).toEqual({
      deviceId: "a",
      tabId: 2,
    });
    expect(resolveTarget({ devices, defaultDeviceId: "a", tab: "2" })).toEqual({
      deviceId: "a",
      tabId: 2,
    });
  });

  it("routes to the explicit, default, or only online browser and follows a tab", () => {
    const dev = (deviceId: string, online: boolean, tabs: Array<[number, string]> = []) => ({
      deviceId,
      label: deviceId,
      browser: "chrome",
      pairedAt: "",
      online,
      tabs: tabs.map(([tabId, url]) => ({ tabId, url, title: "", active: false })),
    });
    const devices = [
      dev("a", true, [[1, "https://a.test"]]),
      dev("b", true, [[2, "https://b.test"]]),
      dev("c", false),
    ];
    expect(resolveTarget({ devices, defaultDeviceId: "a" })).toEqual({ deviceId: "a" });
    expect(resolveTarget({ devices, defaultDeviceId: "a", tab: "b.test" })).toEqual({
      deviceId: "b",
      tabId: 2,
    });
    // Tab ids are per browser: an id the default lacks is not another browser's tab with the same number.
    expect(resolveTarget({ devices, defaultDeviceId: "a", tab: "2" })).toEqual({ deviceId: "a" });
    // Unless an agent works in that other tab: after a restart of the server the number is all that is left to go by.
    const working = [
      devices[0]!,
      { ...devices[1]!, tabs: devices[1]!.tabs.map((t) => ({ ...t, agent: true })) },
    ];
    expect(resolveTarget({ devices: working, defaultDeviceId: "a", tab: 2 })).toEqual({
      deviceId: "b",
      tabId: 2,
    });
    expect(resolveTarget({ devices, defaultDeviceId: "c" })).toHaveProperty("error");
    expect(resolveTarget({ devices, defaultDeviceId: null, deviceId: "c" })).toHaveProperty(
      "error",
    );
    expect(resolveTarget({ devices: devices.slice(1), defaultDeviceId: "c" })).toEqual({
      deviceId: "b",
    });
  });
});

/** What a call means to the browsers there are. */
const resolveTarget = ({
  devices,
  defaultDeviceId,
  ...asked
}: Asked & { devices: DeviceView[]; defaultDeviceId: string | null }) =>
  resolve(devices, defaultDeviceId, asked).target;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

describe("several vixi-chrome processes on one port", () => {
  it("proxies to the owner, rejects a wrong secret, and takes over when the owner exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-mcp-multi-"));
    const port = await freePort();
    const opts = { env: { VIXI_CHROME_HOME: dir }, port, distPath: "/x/dist" };
    const first = createServer(opts);
    const second = createServer(opts);
    try {
      await first.start();
      await second.start();
      expect(first.role).toBe("owner");
      expect(second.role).toBe("proxy");
      const info = JSON.parse(readFileSync(join(dir, "bridge.json"), "utf8"));
      expect(info).toMatchObject({ pid: process.pid, port });
      expect(modeOf(join(dir, "bridge.json"))).toBe(PRIVATE);

      const call = async (s: typeof first, name: string, args: Json = {}) =>
        (await s.handle({
          jsonrpc: "2.0",
          id: ++ids,
          method: "tools/call",
          params: { name, arguments: args },
        }))!.result as { content: Json[]; isError?: boolean };

      // Pairing through the proxy: the code lives in the owner, so the extension's POST to the port works.
      const { code } = JSON.parse((await call(second, "chrome_connect")).content[0]!.text);
      const res = await fetch(`http://127.0.0.1:${port}/api/browser-extension/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, label: "Chrome", browser: "chrome", extensionVersion: "1" }),
      });
      const { token } = (await res.json()) as { token: string };
      const answer = () => ({
        ok: true,
        result: { snapshot: "- link [ref=e9]" },
        truncated: false,
      });
      await connectExtension(token, answer, port);

      const snap = await call(second, "chrome_snapshot", { tab: "7" });
      expect(snap.isError).toBeUndefined();
      expect(snap.content[0]!.text).toContain("[ref=e9]");
      const status = JSON.parse((await call(second, "chrome_status")).content[0]!.text);
      expect(status).toMatchObject({ bridge: "proxy", ownerPid: process.pid });

      const rpc = (auth?: string) =>
        fetch(`http://127.0.0.1:${port}/mcp-rpc`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
          body: JSON.stringify({ name: "chrome_status", arguments: {} }),
        });
      expect((await rpc("Bearer wrong")).status).toBe(401);
      expect((await rpc()).status).toBe(401);
      expect((await rpc(`Bearer ${info.token}`)).status).toBe(200);

      await first.close();
      expect(existsSync(join(dir, "bridge.json"))).toBe(false);

      // The real extension reconnects through its backoff; emulate that while the proxy's next call takes over.
      const pending = call(second, "chrome_snapshot", { tab: "7" });
      let reconnected = false;
      while (!reconnected) {
        reconnected = await connectExtension(token, answer, port).then(
          () => true,
          () => new Promise<boolean>((r) => setTimeout(() => r(false), 20)),
        );
      }
      const after = await pending;
      expect(after.isError).toBeUndefined();
      expect(after.content[0]!.text).toContain("[ref=e9]");
      expect(second.role).toBe("owner");
      expect(JSON.parse(readFileSync(join(dir, "bridge.json"), "utf8")).token).not.toBe(info.token);
    } finally {
      await first.close();
      await second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a shared daemon", () => {
  it("starts one daemon, keeps it past the stdio process, and restarts it after a crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-mcp-daemon-"));
    const port = await freePort();
    const opts = { env: { VIXI_CHROME_HOME: dir }, port, distPath: "/x/dist" };
    const daemons: ReturnType<typeof createServer>[] = [];
    const spawnDaemon = () => {
      const d = createServer(opts);
      daemons.push(d);
      void d.start();
    };
    const client = (): ReturnType<typeof createServer> =>
      createServer({ ...opts, spawnDaemon, daemonReadyMs: 3_000 });
    const status = async (s: ReturnType<typeof createServer>) =>
      JSON.parse(
        (
          (await s.handle({
            jsonrpc: "2.0",
            id: ++ids,
            method: "tools/call",
            params: { name: "chrome_status", arguments: {} },
          }))!.result as { content: Json[] }
        ).content[0]!.text,
      );
    const first = client();
    const second = client();
    try {
      // Two sessions starting at once may both spawn; `serve` exits when it loses the port, so one daemon owns it.
      await Promise.all([first.start(), second.start()]);
      expect(daemons.filter((d) => d.role === "owner")).toHaveLength(1);
      const spawned = daemons.length;
      await client().start();
      expect(daemons).toHaveLength(spawned);
      expect([first.role, second.role]).toEqual(["proxy", "proxy"]);
      expect(await status(first)).toMatchObject({ bridge: "proxy" });

      await first.close();
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(await health.json()).toMatchObject({ ok: true, online: false });

      // The daemon dies without cleaning up bridge.json: the next call is refused, starts a new daemon and retries.
      const crashed = daemons.find((d) => d.role === "owner")!;
      await crashed.bridge.close();
      expect(await status(second)).toMatchObject({ bridge: "proxy" });
      expect(daemons).toHaveLength(spawned + 1);
      expect(daemons.at(-1)!.role).toBe("owner");
    } finally {
      await first.close();
      await second.close();
      for (const d of daemons) await d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces a daemon left by an older version, and leaves a newer one running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-mcp-version-"));
    const opts = { env: { VIXI_CHROME_HOME: dir }, port: await freePort(), distPath: "/x/dist" };
    const file = join(dir, "bridge.json");
    const daemons: ReturnType<typeof createServer>[] = [];
    const spawnDaemon = () => {
      const d = createServer({ ...opts, onShutdown: () => void d.close() });
      daemons.push(d);
      void d.start();
    };
    const useWhenDaemonIs = async (version: string) => {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version }));
      const s = createServer({ ...opts, spawnDaemon, daemonReadyMs: 3_000 });
      await s.start();
      const call = { name: "chrome_status", arguments: {} };
      await s.handle({ jsonrpc: "2.0", id: ++ids, method: "tools/call", params: call });
      await s.close();
      return daemons.length;
    };
    try {
      spawnDaemon();
      await vi.waitFor(() => readFileSync(file));
      expect(await useWhenDaemonIs(`${VERSION}.1`)).toBe(1);
      expect(await useWhenDaemonIs("1.2.0")).toBe(2);
      expect(isOlder("1.9.0", "1.10.0")).toBe(true);
      expect(isOlder("1.10.0", "1.9.0")).toBe(false);
      expect(isOlder("1.3.0", "1.3.0-rc.1")).toBe(false);
    } finally {
      for (const d of daemons) await d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("serveStdio", () => {
  it("answers a last request without a newline before ending, and stops when the client is gone", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const handle = async (m: unknown) => {
      await new Promise((r) => setTimeout(r, 20));
      return { jsonrpc: "2.0", id: (m as Json).id, result: {} };
    };
    const done = serveStdio(handle, input, output);
    input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    await done;
    expect(JSON.parse(output.read().toString())).toMatchObject({ id: 1, result: {} });

    const broken = new PassThrough();
    const gone = serveStdio(handle, new PassThrough(), broken);
    broken.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await gone;
  });
});

describe("fresh daemon", () => {
  it("lets a browser call wait for the extension to reconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-mcp-fresh-"));
    const port = await freePort();
    const opts = { env: { VIXI_CHROME_HOME: dir }, port, distPath: "/x/dist" };
    const daemons: ReturnType<typeof createServer>[] = [];
    const client = createServer({
      ...opts,
      spawnDaemon: () => {
        const d = createServer(opts);
        daemons.push(d);
        void d.start();
      },
    });
    try {
      // Paired earlier; the extension is still in its reconnect backoff when the first call starts the daemon.
      const { token } = new DeviceStore(dir).add({ label: "Chrome", browser: "chrome" }, true);
      const pending = client.handle({
        jsonrpc: "2.0",
        id: ++ids,
        method: "tools/call",
        params: { name: "chrome_tabs", arguments: {} },
      });
      while (!daemons.some((d) => d.role === "owner")) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 200));
      await connectExtension(
        token,
        () => ({ ok: true, result: { tabs: [] }, truncated: false }),
        port,
      );
      const r = (await pending)!.result as { content: Json[]; isError?: boolean };
      expect(r.isError).toBeUndefined();
    } finally {
      await client.close();
      for (const d of daemons) await d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates default current tab across concurrent MCP sessions sharing one daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-mcp-sessions-"));
    const owner = createServer({ env: { VIXI_CHROME_HOME: dir }, port: 0, distPath: "/x/dist" });
    await owner.start();
    const port = owner.bridge.port;
    const proxyA = createServer({ env: { VIXI_CHROME_HOME: dir }, port, distPath: "/x/dist" });
    const proxyB = createServer({ env: { VIXI_CHROME_HOME: dir }, port, distPath: "/x/dist" });
    try {
      const codeRes = (await owner.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "chrome_connect", arguments: {} },
      }))!.result as { content: Json[] };
      const code = JSON.parse(codeRes.content[0]!.text).code as string;
      const { token } = (await (
        await fetch(`${owner.bridge.origin}/api/browser-extension/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, label: "Shared Chrome", browser: "chrome" }),
        })
      ).json()) as { token: string };

      let nextTab = 100;
      const ext = await connectExtension(
        token,
        (p) => {
          if (p.tool === "browser.open") {
            const tab = String(++nextTab);
            return { ok: true, result: { tab, url: p.args.url, opened: true }, truncated: false };
          }
          if (p.tool === "browser.snapshot") {
            return {
              ok: true,
              result: {
                tab: String(p.args.tab),
                url: "https://x/",
                snapshot: `- tab ${p.args.tab}`,
              },
              truncated: false,
            };
          }
          if (p.tool === "browser.close") {
            return { ok: true, result: { closed: true, tab_closed: true }, truncated: false };
          }
          return { ok: true, result: {}, truncated: false };
        },
        port,
      );

      const callAs = async (
        client: ReturnType<typeof createServer>,
        name: string,
        args: Json = {},
      ) =>
        (await client.handle({
          jsonrpc: "2.0",
          id: ++ids,
          method: "tools/call",
          params: { name, arguments: args },
        }))!.result as { content: Json[]; isError?: boolean };

      // Session A opens tab 101; Session B opens tab 102.
      const aOpen = JSON.parse(
        (await callAs(proxyA, "chrome_open", { url: "https://a.test" })).content[0]!.text,
      );
      const bOpen = JSON.parse(
        (await callAs(proxyB, "chrome_open", { url: "https://b.test" })).content[0]!.text,
      );
      expect(aOpen.tab).toBe("101");
      expect(bOpen.tab).toBe("102");
      const [a, b] = ext.invokes.map(({ session }) => session);
      expect(a).toEqual(expect.any(String));
      expect(b).not.toBe(a);

      // A daemon that has just started knows no session's tab: it does not guess.
      expect((await callAs(owner, "chrome_snapshot")).content[0]!.text).toMatch(/^no_tab: /);

      // Calling without `tab` targets each session's own tab, never the other session's.
      const aSnap = await callAs(proxyA, "chrome_snapshot");
      const bSnap = await callAs(proxyB, "chrome_snapshot");
      expect(aSnap.content[0]!.text).toContain("- tab 101");
      expect(bSnap.content[0]!.text).toContain("- tab 102");

      // Closing Session A's only tab yields no_tab for Session A instead of hijacking Session B's tab 102.
      await callAs(proxyA, "chrome_close", { tab: "101" });
      const aAfterClose = await callAs(proxyA, "chrome_snapshot");
      expect(aAfterClose.isError).toBe(true);
      expect(aAfterClose.content[0]!.text).toContain("no_tab");
      const snapshots = ext.invokes.filter((i) => i.tool === "browser.snapshot");
      expect(snapshots.map((i) => i.session)).toEqual([a, b]);

      // An agent that leaves many tabs open is reminded of them, and only of its own.
      const hints: unknown[] = [];
      for (let i = 0; i < 6; i++) {
        const { content } = await callAs(proxyA, "chrome_open", { url: "https://a.test" });
        hints.push(JSON.parse(content[0]!.text).hint);
      }
      expect(hints.slice(0, 5)).toEqual(Array(5).fill(undefined));
      expect(hints[5]).toMatch(/^You have 6 tabs open\./);
    } finally {
      await proxyA.close();
      await proxyB.close();
      await owner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles duplicate browser labels and multi-device tab-name ambiguity cleanly", () => {
    const dev = (
      deviceId: string,
      label: string,
      online: boolean,
      tabs: Array<{ tabId: number; title: string; url: string; active: boolean }> = [],
    ) => ({ deviceId, label, browser: "chrome", pairedAt: "", online, tabs });

    // Stale offline duplicate + live browser with the same label -> picks the live one.
    expect(
      resolveTarget({
        devices: [dev("old-1", "Chrome on macOS", false), dev("new-2", "Chrome on macOS", true)],
        defaultDeviceId: "old-1",
        deviceId: "Chrome on macOS",
      }),
    ).toEqual({ deviceId: "new-2" });

    // Two live browsers sharing the same label -> explicit ambiguity error with deviceIds.
    const dupOnline = resolveTarget({
      devices: [dev("d1", "Chrome", true), dev("d2", "Chrome", true)],
      defaultDeviceId: null,
      deviceId: "Chrome",
    });
    expect("error" in dupOnline && dupOnline.error).toContain("d1");
    expect("error" in dupOnline && dupOnline.error).toContain("d2");

    // Tab title matching on TWO online browsers -> explicit ambiguity error instead of silently picking the first.
    const multiTab = resolveTarget({
      devices: [
        dev("d1", "Work", true, [
          { tabId: 1, title: "GitHub", url: "https://github.com", active: true },
        ]),
        dev("d2", "Personal", true, [
          { tabId: 2, title: "GitHub", url: "https://github.com", active: true },
        ]),
      ],
      defaultDeviceId: null,
      tab: "GitHub",
    });
    expect("error" in multiTab && multiTab.error).toContain("several browsers");
  });
});

const cli = fileURLToPath(new URL("../dist-mcp/cli.mjs", import.meta.url));

describe.skipIf(!existsSync(cli))("built cli.mjs", () => {
  it("answers initialize and tools/list over stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-mcp-cli-"));
    const child = spawn(process.execPath, [cli], {
      env: {
        ...process.env,
        VIXI_CHROME_HOME: dir,
        VIXI_CHROME_PORT: "0",
        VIXI_CHROME_INPROCESS: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      const lines: Json[] = [];
      const got = new Promise<void>((resolve) => {
        let buf = "";
        child.stdout.on("data", (c: Buffer) => {
          buf += c.toString();
          for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
            lines.push(JSON.parse(buf.slice(0, i)));
            if (lines.length === 2) resolve();
          }
        });
      });
      child.stdin.write(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "1999-01-01", capabilities: {} },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ]
          .map((m) => JSON.stringify(m) + "\n")
          .join(""),
      );
      await got;
      const byId = Object.fromEntries(lines.map((l) => [l.id, l.result]));
      expect(byId[1]).toMatchObject({
        protocolVersion: "2025-11-25",
        serverInfo: { name: "vixi-chrome" },
      });
      expect(byId[2].tools.map((t: Json) => t.name)).toContain("chrome_snapshot");
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
