import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOSE_NO_PONG,
  Connection,
  MAX_FRAME_BYTES,
  tooBig,
  type WsCtor,
} from "../src/background/connection";
import { Dispatcher } from "../src/background/hnp";
import { FakeWebSocket, flush, TEST_SERVER_KEY } from "./helpers";

const params = () => ({
  deviceId: "dev-1",
  label: "Chrome on macOS",
  browser: "chrome",
  extensionVersion: "0.1.0",
  tools: ["browser.tabs"],
});

function setup(heartbeatMs = 20_000, maxPerSec = 40) {
  const dispatcher = new Dispatcher({
    tools: { "browser.tabs": async () => ({ browser: "chrome", tabs: [] }) },
    registerParams: params,
    notify: (m, p) => conn.notify(m, p),
  });
  const events: string[] = [];
  const conn: Connection = new Connection(
    "wss://vixi.test/ws/browser-extension",
    { token: "tok-123", serverKey: TEST_SERVER_KEY },
    dispatcher,
    params,
    {
      onRegistered: () => events.push("registered"),
      onRegisterFailed: (c) => events.push(`register_failed:${String(c)}`),
    },
    FakeWebSocket as unknown as WsCtor,
    heartbeatMs,
    maxPerSec,
  );
  return { conn, events, ws: () => FakeWebSocket.last() };
}

describe("Connection", () => {
  beforeEach(() => FakeWebSocket.reset());
  afterEach(() => vi.useRealTimers());

  it("asks the server to sign a nonce and registers with plain JSON-RPC once it has", async () => {
    const { conn, ws } = setup();
    await conn.opened;
    expect(ws().url).toBe("wss://vixi.test/ws/browser-extension");
    expect(ws().protocols).toEqual(["vixi-browser-2", expect.stringMatching(/^n\.[\w-]{32}$/)]);
    expect(ws().sent[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "node.register",
      params: params(),
    });
    expect(typeof (ws().sent[0] as { id?: unknown }).id).toBe("string");
  });

  it("retries register after an error and reports it once answered", async () => {
    vi.useFakeTimers();
    const { conn, events, ws } = setup(60_000);
    await conn.opened;
    await vi.advanceTimersByTimeAsync(0);
    const first = ws()
      .rpcs()
      .find((b) => b.method === "node.register")!;
    ws().receive({ jsonrpc: "2.0", id: first.id, error: { code: -32000, message: "not ready" } });
    await vi.advanceTimersByTimeAsync(5_000);
    const regs = ws()
      .rpcs()
      .filter((b) => b.method === "node.register");
    expect(regs).toHaveLength(2);
    ws().receive({ jsonrpc: "2.0", id: regs[1]!.id, result: { ok: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.registered).toBe(true);
    expect(events).toEqual(["register_failed:-32000", "registered"]);
    conn.close();
  });

  it("serves tool.invoke and answers with the same id", async () => {
    const { conn, ws } = setup();
    await conn.opened;
    ws().receive({
      jsonrpc: "2.0",
      id: "i-1",
      method: "tool.invoke",
      params: { call_id: "c1", tool: "browser.tabs", args: {}, timeout_s: 5 },
    });
    await flush();
    const resp = ws()
      .rpcs()
      .find((b) => b.id === "i-1");
    expect(resp).toEqual({
      jsonrpc: "2.0",
      id: "i-1",
      result: {
        call_id: "c1",
        ok: true,
        result: { browser: "chrome", tabs: [] },
        truncated: false,
      },
    });
  });

  it("sends a tool.result notification for notification invokes", async () => {
    const { conn, ws } = setup();
    await conn.opened;
    ws().receive({
      jsonrpc: "2.0",
      method: "tool.invoke",
      params: { call_id: "n1", tool: "browser.tabs" },
    });
    await flush();
    expect(
      ws()
        .rpcs()
        .find((b) => b.method === "tool.result"),
    ).toMatchObject({ params: { call_id: "n1", ok: true } });
  });

  it("heartbeats every 20 s with a node.ping request", async () => {
    vi.useFakeTimers();
    const { conn, ws } = setup();
    await vi.advanceTimersByTimeAsync(0);
    await conn.opened;
    const before = ws().sent.length;
    await vi.advanceTimersByTimeAsync(20_000);
    const after = ws().sent.slice(before) as Array<{ method?: string }>;
    expect(after.some((f) => f.method === "node.ping")).toBe(true);
    conn.close();
  });

  it("a missing pong for two beats closes the socket (half-open line), so the node reconnects", async () => {
    vi.useFakeTimers();
    const { conn, ws } = setup();
    await vi.advanceTimersByTimeAsync(0);
    await conn.opened;
    let closed: unknown = null;
    void conn.closed.then((i) => {
      closed = i;
    });
    await vi.advanceTimersByTimeAsync(20_000); // first ping
    ws().receive({ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "method not found" } }); // any answer is a pong
    await vi.advanceTimersByTimeAsync(20_000); // answered: still fine, second ping goes out
    expect(closed).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000); // one beat without a pong: wait
    expect(closed).toBeNull();
    await vi.advanceTimersByTimeAsync(20_000); // two beats: dead
    expect(closed).toEqual({ code: CLOSE_NO_PONG, reason: "no pong", opened: true });
    expect(conn.isOpen).toBe(false);
    expect(ws().closedWith?.code).toBe(CLOSE_NO_PONG);
  });

  it("a wake probe needs its own ping answered, not just any frame from the same moment", async () => {
    vi.useFakeTimers();
    const { conn, ws } = setup(60_000);
    await vi.advanceTimersByTimeAsync(0);
    await conn.opened;
    ws().receive({ jsonrpc: "2.0", method: "tool.cancel", params: { call_id: "x" } });
    const answered = conn.probe(1000);
    const ping = ws().rpcs().at(-1)!;
    expect(ping.method).toBe("node.ping");
    ws().receive({ jsonrpc: "2.0", id: ping.id, result: { ok: true } });
    expect(await answered).toBe(true);
    ws().receive({ jsonrpc: "2.0", method: "tool.cancel", params: { call_id: "y" } });
    const silent = conn.probe(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await silent).toBe(false);
    expect(ws().closedWith?.code).toBe(CLOSE_NO_PONG);
  });

  it("measures frames in UTF-8 bytes, not UTF-16 units", () => {
    expect(tooBig("a".repeat(MAX_FRAME_BYTES))).toBe(false);
    expect(tooBig("é".repeat(MAX_FRAME_BYTES / 2 + 1))).toBe(true); // 2 bytes each, half the units
    expect(tooBig("字".repeat(400_000))).toBe(true); // 1.2 MB on the wire, 400 k units
    expect(tooBig("字".repeat(300_000))).toBe(false);
  });

  it("rate-limits outgoing frames", async () => {
    vi.useFakeTimers();
    const { conn, ws } = setup(60_000, 5);
    await vi.advanceTimersByTimeAsync(0);
    await conn.opened;
    const base = ws().sent.length; // node.register (auth.login also counts, but the fake keeps it out of `sent`)
    for (let i = 0; i < 10; i++) conn.notify("x", { i });
    expect(ws().sent.length - base).toBe(5 - 2);
    await vi.advanceTimersByTimeAsync(1010);
    expect(ws().sent.length - base).toBe(5 - 2 + 5); // 5 more in the next second
    await vi.advanceTimersByTimeAsync(1010);
    expect(ws().sent.length).toBe(base + 10);
    conn.close();
  });

  it("reports close codes and whether the socket ever opened", async () => {
    FakeWebSocket.autoOpen = false;
    const { conn, ws } = setup();
    ws().serverClose(1006);
    await expect(conn.opened).rejects.toThrow();
    expect(await conn.closed).toEqual({ code: 1006, reason: "", opened: false });
    FakeWebSocket.autoOpen = true;
    const b = setup();
    await b.conn.opened;
    b.ws().serverClose(4401, "revoked");
    expect(await b.conn.closed).toEqual({ code: 4401, reason: "revoked", opened: true });
  });
});
