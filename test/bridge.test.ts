import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeOrigin, validateOffer } from "../src/background/config";
import type { WsCtor } from "../src/background/connection";
import { ToolError, type ToolFn } from "../src/background/dispatcher";
import { type Badge, BrowserNode } from "../src/background/node";
import { memoryKV } from "../src/background/store";
import {
  drawPath,
  handoffs,
  runBatch,
  shapePoints,
  waitForHandoff,
} from "../src/background/tools/extra";
import { FakeWebSocket, fakeFetch, flush, TEST_SERVER_KEY } from "./helpers";

const ctx = () => ({ callId: "c1", tool: "browser.batch", signal: new AbortController().signal });

describe("browser.batch", () => {
  it("says when a step goes on to another tab", async () => {
    const entered: number[] = [];
    const tools = { "browser.click": async () => ({}) };
    const steps = [1, 1, "2", 2, 1].map((tab) => ({ tool: "click", args: { tab } }));
    await runBatch(tools, { steps }, { ...ctx(), enter: (tab) => entered.push(tab) });
    expect(entered).toEqual([2, 1]);
    await runBatch(
      tools,
      { tab: "5", steps: [{ tool: "click" }, { tool: "click", args: { tab: 6 } }] },
      { ...ctx(), enter: (tab) => entered.push(tab) },
    );
    expect(entered).toEqual([2, 1, 6]);
  });

  const calls: Array<[string, Record<string, unknown>]> = [];
  const tools: Record<string, ToolFn> = {
    "browser.click": async (a) => {
      calls.push(["click", a]);
      return { clicked: true };
    },
    "browser.type": async (a) => {
      calls.push(["type", a]);
      throw new ToolError("invalid", "does not accept text");
    },
    "browser.snapshot": async (a) => ({
      snapshot: "- button [ref=e1]",
      interactive: a.interactiveOnly,
    }),
  };
  beforeEach(() => {
    calls.length = 0;
  });
  const steps = [
    { tool: "browser.type", args: { ref: "e2", text: "x" } },
    { tool: "browser.click", args: { ref: "e1", tab: "9" } },
  ];

  it("stops at the first failure by default and passes the tab through", async () => {
    const r = await runBatch(tools, { tab: "5", steps }, ctx());
    expect(r.ok).toBe(false);
    expect(r.results).toEqual([
      {
        tool: "browser.type",
        ok: false,
        error: { code: "invalid", message: "does not accept text" },
      },
    ]);
    expect(calls).toEqual([["type", { tab: "5", ref: "e2", text: "x" }]]);
  });

  it("continueOnError runs every step (a step may override the tab) and can end with a snapshot", async () => {
    const r = await runBatch(
      tools,
      { tab: "5", steps, continueOnError: true, snapshot: true, interactiveOnly: true },
      ctx(),
    );
    expect(r.results.map((x) => x.ok)).toEqual([false, true]);
    expect(calls[1]).toEqual(["click", { tab: "9", ref: "e1" }]);
    expect(r.snapshot).toEqual({ snapshot: "- button [ref=e1]", interactive: true });
  });

  it("accepts short tool names and echoes the batch tab", async () => {
    const r = await runBatch(tools, { tab: "5", steps: [{ tool: "click", args: {} }] }, ctx());
    expect(r).toMatchObject({ ok: true, tab: "5", results: [{ tool: "browser.click", ok: true }] });
  });

  it("says where the tab is only when it changed, not after every step", async () => {
    let url = "https://a.test/";
    const at = { "browser.click": async () => ({ clicked: true, url, title: "A" }) };
    const r = await runBatch(
      at,
      { steps: [{ tool: "click" }, { tool: "click" }, { tool: "click" }] },
      ctx(),
    );
    expect(r.results.map((x) => (x.result as { url?: string }).url)).toEqual([
      url,
      undefined,
      undefined,
    ]);
    url = "https://b.test/";
    const moved = await runBatch(at, { steps: [{ tool: "click" }] }, ctx());
    expect((moved.results[0]!.result as { url?: string }).url).toBe(url);
  });

  it("runs only the steps chrome_batch allows, whoever sends the batch", async () => {
    const r = await runBatch(
      { ...tools, "browser.evaluate": async () => "ran" },
      { steps: [{ tool: "evaluate", args: { expression: "1" } }] },
      ctx(),
    );
    expect(r.results[0]).toMatchObject({ ok: false, error: { code: "not_allowed" } });
  });

  it("refuses nested batches", async () => {
    const r = await runBatch(
      { ...tools, "browser.batch": async () => ({}) },
      { steps: [{ tool: "browser.batch", args: {} }] },
      ctx(),
    );
    expect(r.results[0]).toMatchObject({ ok: false, error: { code: "invalid" } });
    const short = await runBatch(tools, { steps: [{ tool: "batch" }] }, ctx());
    expect(short.results[0]).toMatchObject({ ok: false, error: { code: "invalid" } });
  });

  it("ends when the user presses Stop, even with continueOnError, and takes no snapshot", async () => {
    let calls = 0;
    const stopped: ToolFn = async () => {
      calls++;
      throw new ToolError("user_stopped", "The user pressed Stop on this tab.");
    };
    const r = await runBatch(
      { ...tools, "browser.click": stopped },
      { steps: Array(3).fill({ tool: "click" }), continueOnError: true, snapshot: true },
      ctx(),
    );
    expect(r).toMatchObject({ ok: false, results: [{ error: { code: "user_stopped" } }] });
    expect(calls).toBe(1);
    expect(r).not.toHaveProperty("snapshot");
  });

  it("tells each step whether another follows, so only the last waits for the page to settle", async () => {
    const more: unknown[] = [];
    const click: ToolFn = async (_a, c) => void more.push(c.batch?.more);
    await runBatch({ "browser.click": click }, { steps: Array(3).fill({ tool: "click" }) }, ctx());
    expect(more).toEqual([true, true, false]);
  });
});

describe("what a batch step is told about the page", () => {
  const noted = () => {
    const seen: unknown[] = [];
    const note: ToolFn = async (_a, c) => void seen.push(c.batch?.since);
    return { seen, note };
  };

  it("a step that reads after one that acts knows which requests to wait for, once", async () => {
    const { seen, note } = noted();
    let request = 7;
    const click: ToolFn = async () => void request++;
    await runBatch(
      { "browser.click": click, "browser.snapshot": note, "browser.text": note },
      {
        steps: ["snapshot", "click", "click", "text", "text"].map((tool) => ({ tool })),
        snapshot: true,
      },
      ctx(),
      () => request,
    );
    // Before anything has acted; after both clicks, from before the first; and then the page has been waited for.
    expect(seen).toEqual([undefined, 7, undefined, undefined]);
  });

  it("the closing snapshot waits too, when nothing has read the page since", async () => {
    const { seen, note } = noted();
    await runBatch(
      { "browser.click": async () => ({}), "browser.snapshot": note },
      { steps: [{ tool: "click" }], snapshot: true },
      ctx(),
      () => 3,
    );
    expect(seen).toEqual([3]);
  });

  it("refuses more pictures than one message can carry", async () => {
    const screenshot: ToolFn = async () => ({ data: "A".repeat(4_000_000), mime: "image/png" });
    const r = await runBatch(
      { "browser.screenshot": screenshot },
      { steps: Array(3).fill({ tool: "screenshot" }) },
      ctx(),
    );
    expect(r.results.map((x) => x.ok)).toEqual([true, true, false]);
  });
});

describe("browser.handoff wait", () => {
  function fakeTabs() {
    const ev = <F extends (...a: never[]) => void>() => {
      const fns = new Set<F>();
      return {
        fns,
        addListener: (f: F) => void fns.add(f),
        removeListener: (f: F) => void fns.delete(f),
        fire: (...a: Parameters<F>) => fns.forEach((f) => f(...a)),
      };
    };
    return {
      onUpdated: ev<(id: number, info: { status?: string }) => void>(),
      onRemoved: ev<(id: number) => void>(),
    };
  }
  const asTabs = (t: ReturnType<typeof fakeTabs>) =>
    t as unknown as Parameters<typeof waitForHandoff>[4];

  it("re-shows the banner after the tab reloads and resolves on Continue from the new page", async () => {
    const tabs = fakeTabs();
    let shown = 0;
    const p = waitForHandoff(
      3,
      60_000,
      new AbortController().signal,
      async () => shown++,
      asTabs(tabs),
    );
    tabs.onUpdated.fire(3, { status: "loading" });
    tabs.onUpdated.fire(4, { status: "complete" });
    tabs.onUpdated.fire(3, { status: "complete" });
    expect(shown).toBe(1);
    handoffs.get(3)!();
    await expect(p).resolves.toBe("continue");
    expect(handoffs.has(3)).toBe(false);
    expect(tabs.onUpdated.fns.size + tabs.onRemoved.fns.size).toBe(0);
  });

  it("ends with tab_closed when the tab closes, and abort cleans up too", async () => {
    const tabs = fakeTabs();
    const p = waitForHandoff(3, 60_000, new AbortController().signal, async () => 0, asTabs(tabs));
    tabs.onRemoved.fire(3);
    await expect(p).resolves.toBe("tab_closed");
    const ac = new AbortController();
    const q = waitForHandoff(3, 60_000, ac.signal, async () => 0, asTabs(tabs));
    ac.abort();
    await expect(q).resolves.toBe("abort");
    expect(handoffs.has(3)).toBe(false);
    expect(tabs.onUpdated.fns.size + tabs.onRemoved.fns.size).toBe(0);
  });
});

describe("browser.draw path", () => {
  it("knows which points hold a stroke's shape: corners, enough of a curve to look round, nothing on a straight line", () => {
    const line = drawPath([
      { x: 0, y: 0 },
      { x: 600, y: 0 },
    ]);
    expect([...shapePoints(line)]).toEqual([0, line.length - 1]);
    const corner = drawPath([
      { x: 0, y: 0 },
      { x: 300, y: 0 },
      { x: 300, y: 300 },
    ]);
    expect(shapePoints(corner).size).toBe(3);

    const circle = Array.from({ length: 361 }, (_, deg) => ({
      x: 100 * Math.cos((deg * Math.PI) / 180),
      y: 100 * Math.sin((deg * Math.PI) / 180),
    }));
    const kept = [...shapePoints(circle)].sort((a, b) => a - b);
    expect(kept.length).toBeLessThan(40);
    // A gap of g degrees leaves the circle by 100 (1 - cos(g / 2)) px.
    const widest = Math.max(...kept.slice(1).map((k, i) => k - kept[i]!));
    expect(100 * (1 - Math.cos((widest * Math.PI) / 360))).toBeLessThanOrEqual(1.01);
  });

  it("interpolates straight segments, first and last points exact", () => {
    const p = drawPath(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ],
      { steps: 4 },
    );
    expect(p).toEqual([
      { x: 0, y: 0 },
      { x: 5, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 5 },
      { x: 10, y: 10 },
    ]);
  });

  it("smooth paths pass through every control point", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 50, y: 40 },
      { x: 100, y: 0 },
    ];
    const p = drawPath(pts, { smooth: true, steps: 20 });
    expect(p[0]).toEqual(pts[0]);
    expect(p.at(-1)).toEqual(pts[2]);
    expect(p).toContainEqual(pts[1]);
    expect(p.length).toBe(21);
    const straight = drawPath(pts, { steps: 20 });
    expect(p[5]!.y).toBeGreaterThan(straight[5]!.y); // bends out between control points where a polyline stays straight
  });
});

describe("pair offers", () => {
  it("normalizes a typed server address (http for loopback, https otherwise)", () => {
    // One name for the local server, so its page, its pairing and its pinned key always compare equal.
    expect(normalizeOrigin("localhost:19990/")).toBe("http://127.0.0.1:19990");
    expect(normalizeOrigin("127.0.0.1:4100")).toBe("http://127.0.0.1:4100");
    expect(normalizeOrigin("vixi.example.com/")).toBe("https://vixi.example.com");
    expect(normalizeOrigin("http://vixi.example.com/app")).toBe("http://vixi.example.com");
    expect(normalizeOrigin("localhost.evil.com")).toBe("https://localhost.evil.com");
  });

  it("accepts a loopback MCP server's /pair page for its own origin", () => {
    expect(
      validateOffer(
        { code: "ABCD-EFGH", server: "http://127.0.0.1:4100" },
        "http://127.0.0.1:4100",
      ),
    ).toEqual({ code: "ABCD-EFGH", server: "http://127.0.0.1:4100" });
    expect(
      validateOffer(
        { code: "ABCD-EFGH", server: "http://127.0.0.1:4100" },
        "http://127.0.0.1:4101",
      ),
    ).toBeNull();
  });

  it("accepts only a loopback page's own origin", () => {
    expect(
      validateOffer({ code: "VX7-K2Q9", server: "https://evil.example" }, "https://evil.example"),
    ).toBeNull();
    expect(
      validateOffer(
        { code: "VX7-K2Q9", server: "http://127.0.0.1:19989/" },
        "http://127.0.0.1:19989",
      ),
    ).toEqual({ code: "VX7-K2Q9", server: "http://127.0.0.1:19989" });
    expect(
      validateOffer(
        { code: "VX7-K2Q9", server: "http://localhost:4000" },
        "http://127.0.0.1:19989",
      ),
    ).toBeNull();
    expect(
      validateOffer(
        { code: "VX7-K2Q9", server: "https://127.0.0.1:19989" },
        "http://127.0.0.1:19989",
      ),
    ).toBeNull();
    expect(
      validateOffer(
        { code: "<script>", server: "http://127.0.0.1:19989" },
        "http://127.0.0.1:19989",
      ),
    ).toBeNull();
    expect(
      validateOffer({ code: 1, server: "http://127.0.0.1:19989" }, "http://127.0.0.1:19989"),
    ).toBeNull();
  });
});

/** The extension verifies the server's signature with WebCrypto, which settles off the event loop's timers. */
const online = async (node: BrowserNode) => {
  for (let i = 0; i < 200 && node.status.phase !== "online"; i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(node.status.phase).toBe("online");
};

describe("pairing and connecting", () => {
  beforeEach(() => FakeWebSocket.reset());
  afterEach(() => FakeWebSocket.reset());

  function makeNode(
    ff = fakeFetch({
      "POST /api/browser-extension/pair": () => ({
        json: { deviceId: "dev-1", token: "tok-1", serverKey: TEST_SERVER_KEY },
      }),
    }),
  ) {
    const local = memoryKV();
    const badges: Badge[] = [];
    const node = new BrowserNode({
      local,
      session: memoryKV(),
      tools: { "browser.tabs": async () => ({}), "browser.click": async () => ({}) },
      fetch: ff.fetch,
      WebSocket: FakeWebSocket as unknown as WsCtor,
      setBadge: (b) => badges.push(b),
      version: "1.2.3",
      browser: "chrome",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131",
      heartbeatMs: 60_000,
    });
    return { node, local, ff, badges };
  }

  it("pairs with the code, pins the server key, and registers once the server proves it", async () => {
    const { node, local, ff } = makeNode();
    await node.init();
    await node.pair("localhost:19990", " vx7-k2q9 ");
    expect(ff.calls[0]).toMatchObject({
      method: "POST",
      url: "http://127.0.0.1:19990/api/browser-extension/pair",
      body: {
        code: "VX7-K2Q9",
        label: "Chrome on macOS",
        browser: "chrome",
        extensionVersion: "1.2.3",
      },
    });
    expect(local.data.paired).toEqual({
      server: "http://127.0.0.1:19990",
      deviceId: "dev-1",
      token: "tok-1",
      serverKey: TEST_SERVER_KEY,
    });
    await online(node);
    const ws = FakeWebSocket.last();
    expect(ws.url).toBe("ws://127.0.0.1:19990/ws/browser-extension");
    expect(ws.protocols).toEqual(["vixi-browser-2", expect.stringMatching(/^n\./)]);
    expect(ws.sent[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "node.register",
      params: {
        deviceId: "dev-1",
        label: "Chrome on macOS",
        browser: "chrome",
        extensionVersion: "1.2.3",
        tools: ["browser.click", "browser.tabs"],
      },
    });
    expect(node.status.phase).toBe("online");
  });

  it("a 4401 close forgets the token and shows revoked", async () => {
    const { node, local } = makeNode();
    await node.init();
    await node.pair("http://localhost:19990", "CODE1234");
    await online(node);
    FakeWebSocket.last().serverClose(4401, "revoked");
    await flush();
    expect(node.status.phase).toBe("revoked");
    expect(local.data.paired).toBeUndefined();
  });

  it("a 4409 close (replaced by a newer socket) does not reconnect until the user asks", async () => {
    const { node, local } = makeNode();
    await node.init();
    await node.pair("http://localhost:19990", "CODE1234");
    await online(node);
    FakeWebSocket.last().serverClose(4409, "replaced");
    await flush();
    expect(node.status.phase).toBe("offline");
    expect(local.data.paired).toBeDefined();
    await node.watchdog();
    await node.nudge();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
    await node.reconnect();
    await online(node);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(node.status.phase).toBe("online");
  });

  it("disconnecting while a connect is starting never opens a socket with the old token", async () => {
    const { node, local } = makeNode();
    await local.set("paired", {
      server: "http://localhost:19990",
      deviceId: "d",
      token: "t",
      serverKey: TEST_SERVER_KEY,
    });
    const init = node.init();
    await node.disconnect();
    await init;
    await flush();
    expect(FakeWebSocket.instances.filter((w) => w.readyState !== 3)).toHaveLength(0);
    expect(node.status.phase).toBe("unpaired");
  });

  it("after a squatter fails the handshake, the next attempt still connects", async () => {
    FakeWebSocket.squatter = true;
    const { node } = makeNode();
    await node.init();
    await node.pair("http://localhost:19990", "CODE1234");
    for (let i = 0; i < 200 && FakeWebSocket.instances[0]?.readyState !== 3; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(node.status.phase).not.toBe("online");
    for (let i = 0; i < 50 && node.status.phase !== "offline"; i++)
      await new Promise((r) => setTimeout(r, 5));
    // The warning survives the close that follows it.
    expect(node.status).toMatchObject({ phase: "offline", reason: "server" });
    expect(node.status.error).toMatch(/could not prove/);
    FakeWebSocket.squatter = false;
    await node.reconnect();
    await online(node);
  });

  it("drops a pairing made before server keys and asks to pair again", async () => {
    const { node, local } = makeNode();
    await local.set("paired", { server: "http://localhost:19990", deviceId: "d", token: "t" });
    await node.init();
    expect(local.data.paired).toBeUndefined();
    expect(node.status.phase).toBe("unpaired");
    expect(node.status.error).toMatch(/Pair this browser again/);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("refuses a pairing answer without a server key", async () => {
    const { node, local } = makeNode(
      fakeFetch({
        "POST /api/browser-extension/pair": () => ({ json: { deviceId: "d", token: "t" } }),
      }),
    );
    await node.init();
    await node.pair("http://localhost:19990", "CODE1234");
    expect(local.data.paired).toBeUndefined();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("refuses a different server key at the paired address until the user disconnects", async () => {
    const otherKey = { ...TEST_SERVER_KEY, x: TEST_SERVER_KEY.y };
    const { node, local } = makeNode(
      fakeFetch({
        "POST /api/browser-extension/pair": () => ({
          json: { deviceId: "evil", token: "t2", serverKey: otherKey },
        }),
      }),
    );
    const paired = {
      server: "http://127.0.0.1:19990",
      deviceId: "d",
      token: "t",
      serverKey: TEST_SERVER_KEY,
    };
    await local.set("paired", paired);
    await node.init();
    await node.pair("http://localhost:19990", "CODE1234");
    expect(local.data.paired).toEqual(paired);
    expect(node.status.error).toMatch(/not the one this browser is paired with/);
    await node.disconnect();
    await node.pair("http://localhost:19990", "CODE1234");
    expect(local.data.paired).toMatchObject({ deviceId: "evil" });
  });

  it("Pause stops the call that is running, not only the next one", async () => {
    const { node } = makeNode();
    await node.init();
    const cancel = vi.spyOn(node.dispatcher, "cancelRunning");
    await node.setPaused(true);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("pausing lets go of the agent's tabs even while the connection is down", async () => {
    const { node, local, badges } = makeNode();
    await local.set("paired", {
      server: "http://localhost:19990",
      deviceId: "d",
      token: "t",
      serverKey: TEST_SERVER_KEY,
    });
    await node.init(); // connecting: the fake socket never opens
    expect(badges.at(-1)).toBe("reconnecting");
    await local.set("settings", { paused: true });
    await node.setPaused(true);
    expect(badges.at(-1)).toBe("paused"); // index.ts releases every tab on it
  });

  it("a failed re-pair keeps the existing pairing", async () => {
    const { node, local } = makeNode(
      fakeFetch({ "POST /api/browser-extension/pair": () => ({ status: 410, json: {} }) }),
    );
    const paired = {
      server: "http://localhost:19990",
      deviceId: "d",
      token: "t",
      serverKey: TEST_SERVER_KEY,
    };
    await local.set("paired", paired);
    await node.init();
    await node.pair("http://localhost:19990", "BADCODE1");
    expect(local.data.paired).toEqual(paired);
  });

  it("a failed re-pair while online stays online and keeps the agent's tabs", async () => {
    const { node, local, badges } = makeNode(
      fakeFetch({ "POST /api/browser-extension/pair": () => ({ status: 410, json: {} }) }),
    );
    await local.set("paired", {
      server: "http://localhost:19990",
      deviceId: "d",
      token: "t",
      serverKey: TEST_SERVER_KEY,
    });
    await node.init();
    await online(node);
    badges.length = 0;
    await node.pair("http://localhost:19990", "BADCODE1");
    expect(node.status).toMatchObject({ phase: "online", server: "http://127.0.0.1:19990" });
    expect(node.status.error).toMatch(/wrong or expired/);
    expect(badges).not.toContain("off"); // "off" releases every tab Vixi is driving
  });

  it("drops an expired pairing offer instead of pairing with it", async () => {
    let now = 1_000;
    const ff = fakeFetch({
      "POST /api/browser-extension/pair": () => ({
        json: { deviceId: "d", token: "t", serverKey: TEST_SERVER_KEY },
      }),
    });
    const node = new BrowserNode({
      local: memoryKV(),
      session: memoryKV(),
      tools: {},
      fetch: ff.fetch,
      WebSocket: FakeWebSocket as unknown as WsCtor,
      setBadge: () => undefined,
      version: "1",
      browser: "chrome",
      userAgent: "Chrome",
      now: () => now,
    });
    await node.init();
    expect(
      await node.offer({ code: "ABCD-EFGH", server: "http://127.0.0.1:9" }, "http://127.0.0.1:9"),
    ).not.toBeNull();
    now += 11 * 60_000;
    await node.acceptOffer();
    expect(ff.calls).toHaveLength(0);
    expect(node.status.offer).toBeNull();
  });

  it("a wrong code stays unpaired with a plain message", async () => {
    const { node } = makeNode(
      fakeFetch({ "POST /api/browser-extension/pair": () => ({ status: 404, json: {} }) }),
    );
    await node.init();
    await node.pair("http://localhost:19990", "BADCODE1");
    expect(node.status.phase).toBe("unpaired");
    expect(node.status.error).toMatch(/wrong or expired/);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});
