// The built extension in a real Chromium, paired with the real MCP server over the real socket, driving local pages.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { fixtures, startSite, startVixi, textOf, until } from "./harness";

let vixi: Awaited<ReturnType<typeof startVixi>>;
let site: Awaited<ReturnType<typeof startSite>>;
let siteOrigin = "";
const call = (name: string, args: Record<string, unknown> = {}) => vixi.call(name, args);
const ok = (name: string, args: Record<string, unknown> = {}) => vixi.ok(name, args);

beforeAll(async () => {
  site = await startSite();
  siteOrigin = site.origin;
  vixi = await startVixi();
});

afterAll(async () => {
  await vixi?.close();
  await site?.close();
});

describe("a real browser", () => {
  it("pins the server's key at pairing", async () => {
    const paired = (await vixi.worker.evaluate(() => chrome.storage.local.get("paired"))) as {
      paired: { serverKey?: { crv: string } };
    };
    expect(paired.paired.serverKey?.crv).toBe("P-256");
  });

  it("opens, reads, types, clicks, waits and reads back", async () => {
    const windowsBefore = await vixi.worker.evaluate(
      async () => (await chrome.windows.getAll()).length,
    );
    const opened = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/form` }))) as {
      tab: string;
    };
    const tab = opened.tab;
    const snap = textOf(await ok("chrome_snapshot", { tab }));
    const ref = (label: string) => new RegExp(`${label}[^\\n]*\\[ref=(e\\d+)\\]`).exec(snap)?.[1];
    expect(ref('textbox "Name"')).toBeTruthy();
    expect(snap).not.toContain("4242424242424242");

    await ok("chrome_act", { kind: "type", ref: ref('textbox "Name"'), text: "Ada" });
    await ok("chrome_act", { kind: "click", ref: ref('button "Greet"') });
    await ok("chrome_wait", { text: "Hello, Ada" });
    expect(textOf(await ok("chrome_wait", { network_idle: true, timeout_ms: 5000 }))).toMatch(
      /"found":true/,
    );
    // It opened in the user's window, and acting on it never selected it on their screen.
    const placed = await vixi.worker.evaluate(async (id) => {
      const t = await chrome.tabs.get(Number(id));
      const g = await chrome.tabGroups.get(t.groupId);
      return { windows: (await chrome.windows.getAll()).length, active: t.active, group: g.title };
    }, tab);
    expect(placed).toEqual({ windows: windowsBefore, active: false, group: "Vixi" });

    // A link that opens a tab: Vixi adopts it as its own and reports it.
    const popup = JSON.parse(
      textOf(await ok("chrome_act", { tab, kind: "click", selector: "#popup" })),
    ) as {
      new_tabs?: Array<{ tab: string; url: string }>;
    };
    const opened2 = popup.new_tabs?.[0]?.tab;
    expect(popup.new_tabs?.[0]?.url).toContain("?popup");
    const where = await vixi.worker.evaluate(async (id) => {
      const t = await chrome.tabs.get(Number(id));
      return {
        active: t.active,
        group: t.groupId >= 0 ? (await chrome.tabGroups.get(t.groupId)).title : null,
      };
    }, opened2);
    expect(where).toEqual({ active: false, group: "Vixi" });
    await ok("chrome_close", { tab: opened2 });
    // No tab: the current tab is the one just used, not whatever else is open.
    expect(textOf(await ok("chrome_read", { kind: "text" }))).toContain("Hello, Ada");

    const logs = textOf(await ok("chrome_devtools", { kind: "console", contains: "greeted" }));
    expect(logs).toContain("greeted Ada");
    expect(textOf(await ok("chrome_devtools", { kind: "errors" }))).toContain("missing.json");
    expect(textOf(await ok("chrome_evaluate", { expression: "document.title" }))).toContain(
      "Fixture form",
    );
    const valueOf = async (expression: string) =>
      (JSON.parse(textOf(await ok("chrome_evaluate", { expression }))) as { value: unknown }).value;
    // A top-level return in a block, behind a regex with a quote, or only inside a nested function: each gives its value.
    expect(await valueOf("if (document.title) { return 'block' }")).toBe("block");
    expect(await valueOf("const s = 'a\"b'.replace(/[\"']/g, ''); return s")).toBe("ab");
    expect(await valueOf("[1, 2].map((x) => { return x * 2 })")).toEqual([2, 4]);

    // Each step in chrome_batch sends its own targeted cursor (for both type and click).
    const formPage = vixi.ctx.pages().find((p) => p.url().endsWith("/form"))!;
    await formPage.bringToFront();
    const cursorEvents = await vixi.worker.evaluate(async (id) => {
      const seen: Array<{ action?: string; labelKey?: string; hasPos: boolean }> = [];
      await chrome.scripting.executeScript({
        target: { tabId: id, frameIds: [0] },
        world: "ISOLATED",
        func: () => {
          const g = globalThis as unknown as {
            __vixiCursorLog?: Array<{ action?: string; labelKey?: string; hasPos: boolean }>;
          };
          g.__vixiCursorLog = [];
          chrome.runtime.onMessage.addListener((m: Record<string, unknown>) => {
            if (m?.type === "vixi:overlay" && m?.op === "cursor") {
              g.__vixiCursorLog!.push({
                action: typeof m.action === "string" ? m.action : undefined,
                labelKey: typeof m.labelKey === "string" ? m.labelKey : undefined,
                hasPos: typeof m.x === "number" && typeof m.y === "number",
              });
            }
            return false;
          });
        },
      });
      return seen;
    }, Number(tab));
    void cursorEvents;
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
    const loggedCursors = await vixi.worker.evaluate(async (id) => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: id, frameIds: [0] },
        world: "ISOLATED",
        func: () =>
          (
            globalThis as unknown as {
              __vixiCursorLog?: Array<{ action?: string; labelKey?: string; hasPos: boolean }>;
            }
          ).__vixiCursorLog ?? [],
      });
      return r?.result ?? [];
    }, Number(tab));
    expect(loggedCursors).toContainEqual(expect.objectContaining({ action: "type", hasPos: true }));
    expect(loggedCursors).toContainEqual(
      expect.objectContaining({ action: "click", hasPos: true }),
    );

    const shot = await ok("chrome_screenshot");
    expect(shot.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });

    await ok("chrome_act", {
      kind: "upload",
      selector: "#file",
      paths: [join(fixtures, "report.txt")],
    });
    await ok("chrome_wait", { text: "picked report.txt" });
    await ok("chrome_close", { tab });
  });

  it("takes screenshots without resizing the page (a resize makes heavy pages redraw and flash)", async () => {
    const { tab } = JSON.parse(
      textOf(await ok("chrome_open", { url: `${siteOrigin}/resize` })),
    ) as { tab: string };
    await ok("chrome_screenshot", { tab }); // the first attach may show Chrome's debugging bar once
    await ok("chrome_evaluate", { tab, expression: "window.__resizes = 0" });
    // What Chrome draws, seen from a second DevTools client: a capture must never render the page at another size
    // (a clipped capture did, for a frame, at half size on a Retina-like screen: the flash on the user's screen).
    const page = vixi.ctx.pages().find((p) => p.url().endsWith("/resize"))!;
    const watcher = await vixi.ctx.newCDPSession(page);
    const sizes = new Set<string>();
    watcher.on("Page.screencastFrame", (f) => {
      sizes.add(`${f.metadata.deviceWidth}x${f.metadata.deviceHeight}`);
      void watcher
        .send("Page.screencastFrameAck", { sessionId: f.sessionId })
        .catch(() => undefined);
    });
    await watcher.send("Page.startScreencast", { format: "jpeg", quality: 20 });
    await until(async () => sizes.size > 0);
    for (const shot of [{}, { highRes: true }, {}]) {
      const res = await ok("chrome_screenshot", { tab, ...shot });
      // Pixels divided by scale are CSS pixels, so a point read off the picture is a point to click.
      const meta = JSON.parse(
        (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")!
          .text!,
      );
      const k = meta.scale ?? 1;
      expect(k).toBe("highRes" in shot ? 2 : 1);
      expect({ w: meta.width / k, h: meta.height / k }).toEqual(meta.viewport);
    }
    await new Promise((r) => setTimeout(r, 300));
    await watcher.send("Page.stopScreencast");
    await watcher.detach();
    expect([...sizes]).toHaveLength(1);
    await ok("chrome_screenshot", { tab, fullPage: true }); // a short page: the whole of it is on screen
    await ok("chrome_act", { tab, kind: "click", selector: "#go" });
    const { value } = JSON.parse(
      textOf(await ok("chrome_evaluate", { tab, expression: "window.__resizes" })),
    );
    expect(value).toBe(0);
    await ok("chrome_close", { tab });
  });

  it("says when a drag moved nothing, finds split menu items, and reads one iframe", async () => {
    const { tab } = JSON.parse(
      textOf(await ok("chrome_open", { url: `${siteOrigin}/objects` })),
    ) as { tab: string };
    const boxAt = async () =>
      JSON.parse(
        textOf(await ok("chrome_evaluate", { tab, expression: "[box.offsetLeft, box.offsetTop]" })),
      ).value;
    const first = JSON.parse(
      textOf(await ok("chrome_act", { tab, kind: "drag", x: 160, y: 140, dx: 100, dy: 0 })),
    );
    expect(first.source_moved).toBe(false);
    expect(await boxAt()).toEqual([100, 100]);
    const second = JSON.parse(
      textOf(await ok("chrome_act", { tab, kind: "drag", x: 160, y: 140, dx: 100, dy: 0 })),
    );
    expect(second.source_moved).toBeUndefined();
    expect(await boxAt()).toEqual([200, 100]);

    const found = JSON.parse(
      textOf(await ok("chrome_read", { tab, kind: "find", query: "Number" })),
    );
    expect(found.matches[0].text).toBe("Number");
    expect(found.matches[0].in_viewport).toBe(true);

    const snap = textOf(await ok("chrome_snapshot", { tab }));
    const frameRef = /- iframe "Panel"[^\n]*\[ref=(e\d+)\]/.exec(snap)?.[1];
    expect(frameRef).toBeTruthy();
    const scoped = textOf(await ok("chrome_snapshot", { tab, ref: frameRef }));
    expect(scoped).toContain("Inside the frame");
    await ok("chrome_close", { tab });
  });

  it("marks only tracked tabs, never injects into user tabs, and never yanks user tabs into the Vixi group", async () => {
    const marked = (page: Page) =>
      page.evaluate(() => !!document.querySelector("[data-vixi-overlay]"));
    const user = await vixi.ctx.newPage();
    await user.goto(`${siteOrigin}/form`);
    const { tab } = JSON.parse(
      textOf(await ok("chrome_open", { url: `${siteOrigin}/objects` })),
    ) as { tab: string };
    const agent = vixi.ctx.pages().find((p) => p.url().endsWith("/objects"))!;
    await until(() => marked(agent));
    const later = await vixi.ctx.newPage(); // opened while Vixi is working
    await later.goto(`${siteOrigin}/resize`);
    // Switching between user tab and AI tab never interrupts Vixi.
    await agent.bringToFront();
    await later.bringToFront();
    await ok("chrome_snapshot", { tab });
    expect([await marked(user), await marked(later), await marked(agent)]).toEqual([
      false,
      false,
      true,
    ]);
    // Zero global <all_urls> script registration, and ISOLATED-world overlay exists ONLY on the tracked tab.
    const tabs = JSON.parse(textOf(await ok("chrome_tabs"))) as {
      tabs: Array<{ tab: string; url: string }>;
    };
    const userTabId = tabs.tabs.find((t) => t.url.endsWith("/form"))!.tab;
    const laterTabId = tabs.tabs.find((t) => t.url.endsWith("/resize"))!.tab;
    const isolation = await vixi.worker.evaluate(
      async ([uId, lId, aId]) => {
        const scripts = await chrome.scripting.getRegisteredContentScripts();
        const hasOverlay = async (id: number) => {
          const [r] = await chrome.scripting.executeScript({
            target: { tabId: id, frameIds: [0] },
            world: "ISOLATED",
            func: () => "__vixiOverlay" in globalThis,
          });
          return r?.result === true;
        };
        return {
          registeredScripts: scripts.length,
          injected: [await hasOverlay(uId!), await hasOverlay(lId!), await hasOverlay(aId!)],
        };
      },
      [Number(userTabId), Number(laterTabId), Number(tab)],
    );
    expect(isolation).toEqual({ registeredScripts: 0, injected: [false, false, true] });

    // Explicitly reading a user's own tab never moves it into the Vixi tab group.
    await ok("chrome_snapshot", { tab: userTabId });
    const userGroup = await vixi.worker.evaluate(async (id) => {
      const t = await chrome.tabs.get(Number(id));
      return t.groupId;
    }, userTabId);
    expect(userGroup).toBe(-1);

    await Promise.all([user.close(), later.close(), agent.close()]);
  });

  it("runs a 20-step active-tab chrome_batch cleanly and briskly without cursor/settle stall", async () => {
    const { tab } = JSON.parse(
      textOf(await ok("chrome_open", { url: `${siteOrigin}/form`, foreground: true })),
    ) as { tab: string };
    const steps: Array<{ tool: string; args: Record<string, unknown> }> = [];
    for (let k = 0; k < 5; k++) {
      steps.push(
        { tool: "click", args: { selector: "#name" } },
        { tool: "press", args: { key: "Control+a" } },
        { tool: "type", args: { selector: "#name", text: `Row ${k}` } },
        { tool: "press", args: { key: "Tab" } },
      );
    }
    const t0 = Date.now();
    const batch = JSON.parse(textOf(await ok("chrome_batch", { tab, steps }))) as {
      ok: boolean;
      results: Array<{ ok: boolean }>;
    };
    const elapsed = Date.now() - t0;
    expect(batch.ok).toBe(true);
    expect(batch.results).toHaveLength(20);
    // Previously ~8-11 s on an active tab due to per-step 300-450 ms cursor/popup/settle sleeps; now ~1-2 s.
    expect(elapsed).toBeLessThan(4500);
    const val = textOf(
      await ok("chrome_evaluate", { tab, expression: 'document.querySelector("#name").value' }),
    );
    expect(val).toContain("Row 4");
    await ok("chrome_close", { tab });
  });

  it("refuses what it must refuse", async () => {
    const own = await call("chrome_open", { url: `${vixi.srv.bridge.origin}/pair` });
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
    const evalInBatch = await call("chrome_batch", {
      steps: [{ tool: "evaluate", args: { expression: "1" } }],
    });
    expect(textOf(evalInBatch)).toMatch(/Not allowed in a batch/);
  });

  it("gives a process squatting the port neither the token nor control", async () => {
    const port = vixi.srv.bridge.port;
    const token = JSON.stringify(
      await vixi.worker.evaluate(() => chrome.storage.local.get("paired")),
    ).match(/"token":"([^"]+)"/)![1]!;
    await vixi.srv.close();
    const seen: string[] = [];
    const squatter = new WebSocketServer({
      host: "127.0.0.1",
      port,
      handleProtocols: (p) => [...p][0] ?? false,
    });
    squatter.on("connection", (ws, req) => {
      seen.push(String(req.headers["sec-websocket-protocol"]));
      ws.on("message", (d) => seen.push(d.toString()));
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "auth.hello", params: { sig: "forged" } }));
      // Then try to drive the browser anyway.
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tool.invoke",
          params: { call_id: "x", tool: "browser.tabs", args: {} },
        }),
      );
    });
    try {
      await until(async () => seen.length > 0, 60_000);
      await new Promise((r) => setTimeout(r, 1500));
      expect(seen.join("\n")).not.toContain(token);
      expect(seen.join("\n")).not.toContain('"call_id":"x"'); // no answer to its tool call
      // And it could not unpair the browser.
      const still = (await vixi.worker.evaluate(() => chrome.storage.local.get("paired"))) as {
        paired?: unknown;
      };
      expect(still.paired).toBeTruthy();
    } finally {
      await new Promise((r) => squatter.close(r));
    }
  });
});
