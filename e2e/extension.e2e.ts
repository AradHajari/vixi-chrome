// The built extension in a real Chromium, paired with the real MCP server over the real socket, driving local pages.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { fixtures, SLOW_MS, startSite, startVixi, textOf, until } from "./harness";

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

    // Every step of a batch moves the cursor to its own target.
    await vixi.ctx
      .pages()
      .find((p) => p.url().endsWith("/form"))!
      .bringToFront();
    await vixi.worker.evaluate(() => {
      const g = globalThis as unknown as { cursors: string[] };
      g.cursors = [];
      const send = chrome.tabs.sendMessage as (...a: unknown[]) => Promise<unknown>;
      (chrome.tabs as { sendMessage: unknown }).sendMessage = (...a: unknown[]) => {
        const m = a[1] as { op?: string; action?: string; x?: number };
        if (m.op === "cursor" && m.x != null) g.cursors.push(m.action!);
        return send(...a);
      };
    });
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
    expect(
      await vixi.worker.evaluate(() => (globalThis as unknown as { cursors: string[] }).cursors),
    ).toEqual(["type", "click"]);

    const shot = await ok("chrome_screenshot");
    expect(shot.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });

    await ok("chrome_act", {
      kind: "upload",
      selector: "#file",
      paths: [join(fixtures, "report.txt")],
    });
    await ok("chrome_wait", { text: "picked report.txt" });
    await ok("chrome_act", {
      kind: "upload",
      selector: "#file",
      paths: [join(fixtures, "empty.txt")],
    });
    await ok("chrome_wait", { text: "picked empty.txt" });
    await ok("chrome_close", { tab });
  });

  it("runs a script once and waits for what it ends with, however it is written", async () => {
    const { tab } = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/form` }))) as {
      tab: string;
    };
    const evaluate = async (expression: string) =>
      JSON.parse(textOf(await ok("chrome_evaluate", { tab, expression }))).value;
    const later = "new Promise((r) => setTimeout(r, 20, [++window.runs]))";
    await evaluate("window.runs = 0");
    for (const [i, script] of [
      later,
      `await ${later}`,
      `const a = await ${later}; a`,
      `const b = await ${later}; return b`,
      `(async () => { const c = await ${later}; return c })()`,
    ].entries())
      expect(await evaluate(script)).toEqual([i + 1]);
    expect(await evaluate("await 0; 'text'")).toBe("text");
    expect(await evaluate("await 0; null")).toBe(null);
    const failed = await call("chrome_evaluate", {
      tab,
      expression: "(async () => { await 0; throw new Error('went wrong') })()",
    });
    expect(textOf(failed)).toContain("went wrong");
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

  it("leaves the red edge on the screen during a screenshot, and out of the picture", async () => {
    const { tab } = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/edge` }))) as {
      tab: string;
    };
    const lab = await vixi.ctx.newPage(); // decodes pictures
    const page = vixi.ctx.pages().find((p) => p.url().endsWith("/edge"))!;
    await page.bringToFront(); // the user is looking at it
    await ok("chrome_screenshot", { tab });
    const watcher = await vixi.ctx.newCDPSession(page);
    const frames: string[] = [];
    watcher.on("Page.screencastFrame", (f) => {
      frames.push(f.data);
      void watcher
        .send("Page.screencastFrameAck", { sessionId: f.sessionId })
        .catch(() => undefined);
    });
    /** Colours at points of a picture, given in CSS px from the left / top, or from the right / bottom if negative. */
    const colours = (data: string, at: number[][]) =>
      lab.evaluate(
        async ([src, points]) => {
          const img = await createImageBitmap(await (await fetch(src)).blob());
          const g = new OffscreenCanvas(img.width, img.height).getContext("2d")!;
          g.drawImage(img, 0, 0);
          return points.map(([x, y]) => [
            ...g.getImageData(x! < 0 ? img.width + x! : x!, y! < 0 ? img.height + y! : y!, 1, 1)
              .data,
          ]);
        },
        [`data:image/jpeg;base64,${data}`, at] as const,
      );
    const picture = async () =>
      (
        (await ok("chrome_screenshot", { tab })).content as Array<{ type: string; data?: string }>
      ).find((c) => c.type === "image")!.data!;

    await watcher.send("Page.startScreencast", { format: "jpeg", quality: 90 });
    const shot = await picture();
    await new Promise((r) => setTimeout(r, 300));
    await watcher.send("Page.stopScreencast");
    expect(frames.length).toBeGreaterThan(3);
    for (const frame of frames) {
      const [[r, g, b]] = (await colours(frame, [[1, 300]])) as [[number, number, number]];
      expect(r - Math.max(g, b)).toBeGreaterThan(80);
    }

    // The same picture without any indicator on the page, to compare with: along each side, and across the glow.
    const bare = async (on: boolean) =>
      page.evaluate(
        (v) =>
          document
            .querySelector<HTMLElement>("[data-vixi-overlay]")!
            .style.setProperty("visibility", v, "important"),
        on ? "hidden" : "visible",
      );
    await bare(true);
    const [width, height] = await page.evaluate(() => {
      const { clientWidth, clientHeight } = document.documentElement;
      return [clientWidth, clientHeight] as const;
    });
    const plain = (
      await page.screenshot({
        type: "jpeg",
        quality: 92,
        scale: "css",
        clip: { x: 0, y: 0, width, height }, // without the scrollbar
      })
    ).toString("base64");
    await bare(false);
    const points = [1, 5, 9, 14, 20, 30].flatMap((d) => [
      [d, 300],
      [-d, 300],
      [600, d],
      [600, -d],
      [d, d],
      [d, -d],
    ]);
    points.push([-135, 300], [-125, 300], [-115, 300]); // beside and on a mark: everything is where the page has it
    const differ = (a: number[][], b: number[][]) =>
      Math.max(...a.flatMap((p, i) => p.slice(0, 3).map((v, c) => Math.abs(v - b[i]![c]!))));
    expect(differ(await colours(shot, points), await colours(plain, points))).toBeLessThan(12);

    // A modal's backdrop lies over the edge, so it cannot be worked out: the picture is taken without it.
    await page.evaluate(() => document.querySelector<HTMLDialogElement>("#modal")!.showModal());
    const [[r, g]] = (await colours(await picture(), [[1, 300]])) as [[number, number]];
    expect(r - g).toBeLessThan(30);
    await lab.close();
    await ok("chrome_close", { tab });
  });

  it("draws a stroke in the time asked for, and a quick circle still comes out round", async () => {
    const { tab } = JSON.parse(
      textOf(await ok("chrome_open", { url: `${siteOrigin}/form`, foreground: true })),
    );
    const evaluate = async (expression: string) =>
      JSON.parse(textOf(await ok("chrome_evaluate", { tab, expression }))).value;
    await evaluate(
      "window.at = []; addEventListener('pointermove', (e) => at.push([e.x, e.y])); 0",
    );
    const line = [0, 1, 2, 3].map((i) => ({ x: 50 + i * 200, y: 100 }));
    const started = Date.now();
    await ok("chrome_draw", { tab, points: line, durationMs: 300 });
    expect(Date.now() - started).toBeLessThan(1500); // a frame for each of its points would take 1.7 s, and the cursor glides first

    await evaluate("at.length = 0");
    const circle = Array.from({ length: 17 }, (_, i) => ({
      x: 300 + 100 * Math.cos((i * Math.PI) / 8),
      y: 300 + 100 * Math.sin((i * Math.PI) / 8),
    }));
    await ok("chrome_draw", { tab, points: circle, smooth: true, durationMs: 100 });
    const angles = ((await evaluate("at")) as [number, number][]).map(([x, y]) =>
      Math.atan2(y - 300, x - 300),
    );
    const steps = angles
      .slice(2)
      .map((a, i) =>
        Math.abs(Math.atan2(Math.sin(a - angles[i + 1]!), Math.cos(a - angles[i + 1]!))),
      );
    // Straight lines between what the page saw stay within 2 px of the circle.
    expect(100 * (1 - Math.cos(Math.max(...steps) / 2))).toBeLessThan(2);
    await ok("chrome_close", { tab });
  });

  it("types and scrolls inside an iframe from another site by where it is on the screen", async () => {
    const { tab } = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/embed` }))) as {
      tab: string;
    };
    const inner = async () =>
      JSON.parse(textOf(await ok("chrome_evaluate", { tab, expression: "window.inner" }))).value;
    await until(async () => (await inner())?.value === "old");
    await ok("chrome_act", { tab, kind: "click", x: 150, y: 130 });
    await ok("chrome_act", { tab, kind: "type", text: "new" });
    const scrolled = JSON.parse(
      textOf(await ok("chrome_act", { tab, kind: "scroll", x: 300, y: 250, dy: 400 })),
    );
    expect(scrolled).toMatchObject({ moved: true, scroll_y: 400 });
    // Neither page hears what Vixi's own code in the two says to each other.
    expect(await inner()).toMatchObject({ value: "new", y: 400, heard: 0 });
    const strange = await ok("chrome_evaluate", { tab, expression: "window.strange" });
    expect(JSON.parse(textOf(strange)).value).toEqual([]);
    await ok("chrome_close", { tab });
  });

  it("acts on the match a person can see, and says what a field refuses", async () => {
    const { tab } = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/embed` }))) as {
      tab: string;
    };
    const evaluate = async (expression: string) =>
      JSON.parse(textOf(await ok("chrome_evaluate", { tab, expression }))).value;
    await evaluate(`document.body.insertAdjacentHTML("afterbegin", \`
      <p style="display: none"><textarea></textarea><input id="gone" /></p>
      <textarea></textarea><input id="bits" type="number" max="10" />\`), bits.focus()`);
    await ok("chrome_act", { tab, kind: "type", selector: "textarea", text: "seen" });
    expect(
      await evaluate("[...document.querySelectorAll('textarea')].map((t) => t.value)"),
    ).toEqual(["", "seen"]);
    // Typing into a field that cannot take the focus would go to the one that has it.
    const hidden = await call("chrome_act", { tab, kind: "type", selector: "#gone", text: "lost" });
    expect(hidden.isError).toBe(true);
    expect(textOf(hidden)).toMatch(/^hidden: .*not shown/);
    expect(await evaluate("document.activeElement.value")).toBe("seen");

    const set = async (value: string) =>
      JSON.parse(
        textOf(await ok("chrome_act", { tab, kind: "form_input", selector: "#bits", value })),
      );
    expect((await set("9")).note).toBeUndefined();
    expect((await set("11")).note).toMatch(/does not allow this value.*10/);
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

    // An object under a pane that only a click takes away: one drag selects it and moves it.
    const evaluate = async (expression: string) =>
      JSON.parse(textOf(await ok("chrome_evaluate", { tab, expression }))).value;
    const chart = JSON.parse(
      textOf(await ok("chrome_act", { tab, kind: "drag", x: 180, y: 480, dx: 300, dy: 40 })),
    );
    expect(chart).toMatchObject({ dragged: true, selected_first: true });
    expect(chart.source_moved).toBeUndefined();
    const [left, top] = await evaluate("[chart.offsetLeft, chart.offsetTop]");
    expect(Math.hypot(left - 400, top - 480)).toBeLessThan(6);
    // Drawing on a canvas moves no element: that says nothing about the drag.
    const drawn = await ok("chrome_act", { tab, kind: "drag", x: 450, y: 150, dx: 50, dy: 50 });
    expect(JSON.parse(textOf(drawn)).source_moved).toBeUndefined();
    // In the window, but scrolled out of the pane it is in.
    await ok("chrome_act", { tab, kind: "click", selector: "#list button:last-child" });
    expect(await evaluate("list.dataset.clicked")).toBe("Item 9");
    // A list drawn again after the drop, with another card where this one was: dragged once, not twice.
    await ok("chrome_act", { tab, kind: "drag", x: 800, y: 120, dx: 0, dy: 120 });
    expect(await evaluate("[drops, cards.join('')]")).toEqual([1, "BCA"]);

    // A selection dragged with Shift held, in an editor that watches the key and not the mouse event's flag.
    await evaluate(`["keydown", "mousedown", "mouseup", "keyup"].forEach((type) =>
      addEventListener(type, (e) => (seen ??= []).push(e.key ?? type + e.shiftKey)), (window.seen = null))`);
    await ok("chrome_act", {
      tab,
      kind: "drag",
      x: 700,
      y: 560,
      dx: 40,
      dy: 20,
      modifiers: ["shift"],
    });
    expect(await evaluate("seen")).toEqual(["Shift", "mousedowntrue", "mouseuptrue", "Shift"]);

    const found = JSON.parse(
      textOf(await ok("chrome_read", { tab, kind: "find", query: "Number" })),
    );
    expect(found.matches[0].text).toBe("Number"); // and not said to be off screen
    expect(found.matches[0].in_viewport).toBeUndefined();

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

  it("does not add up waits between the steps of a batch", async () => {
    const { tab } = JSON.parse(
      textOf(await ok("chrome_open", { url: `${siteOrigin}/form`, foreground: true })),
    ) as { tab: string };
    const steps = [0, 1, 2, 3, 4].flatMap((row) => [
      { tool: "click", args: { selector: "#name" } },
      { tool: "press", args: { key: "Control+a" } },
      { tool: "type", args: { selector: "#name", text: `Row ${row}` } },
      { tool: "press", args: { key: "Tab" } },
    ]);
    const started = Date.now();
    const batch = JSON.parse(textOf(await ok("chrome_batch", { tab, steps })));
    expect(batch.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(4500); // five clicks on their own already wait 1.75 s
    expect(
      textOf(await ok("chrome_evaluate", { tab, expression: "document.all.name.value" })),
    ).toContain("Row 4");
    await ok("chrome_close", { tab });
  });

  it("waits in a batch for a menu the step before is still opening", async () => {
    const { tab } = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/menu` })));
    const steps = [
      { tool: "click", args: { selector: "#open" } },
      { tool: "click", args: { selector: "#item" } },
      { tool: "wait", args: { text: "renamed" } },
    ];
    const batch = JSON.parse(textOf(await ok("chrome_batch", { tab, steps })));
    expect(batch.ok).toBe(true);
    expect(batch.results[2]).toBe("wait"); // done, and nothing more to say
    // Names read as they look: an underlined letter does not split a word, separate boxes do.
    const names = textOf(await ok("chrome_snapshot", { tab }));
    expect(names).toContain('button "Rename"');
    expect(names).toContain('button "Inbox 3 new"');
    // A drawn checkbox: what covers the control is its own ring, not something in the way.
    await ok("chrome_act", { tab, kind: "click", selector: "#box" });
    expect(textOf(await ok("chrome_snapshot", { tab }))).toMatch(/checkbox "Header row".* checked/);
    expect(names).toMatch(/- canvas \[ref=e\d+\] 300x200 at 40,120/);
    await ok("chrome_close", { tab });
  });

  it("shows the bar while a page is still loading, and Stop works in the middle of a batch", async () => {
    const opening = ok("chrome_open", { url: `${siteOrigin}/form?slow`, foreground: true });
    const loading = async () => vixi.ctx.pages().find((p) => p.url().endsWith("/form?slow"));
    await until(async () => !!(await loading()));
    const page = (await loading())!;
    const state = () =>
      page.evaluate(() => ({
        marked: !!document.querySelector("[data-vixi-overlay]"),
        loading: document.readyState === "loading",
      }));
    await until(async () => (await state()).marked, SLOW_MS);
    expect((await state()).loading).toBe(true);
    const { tab } = JSON.parse(textOf(await opening)) as { tab: string };

    const started = Date.now();
    const running = call("chrome_batch", {
      tab,
      continueOnError: true,
      steps: [
        { tool: "click", args: { selector: "#greet" } },
        { tool: "wait", args: { ms: 20_000 } },
        { tool: "click", args: { selector: "#greet" } },
      ],
    });
    await page.waitForFunction(() => document.getElementById("out")!.textContent === "Hello, ");
    // The shadow root is closed, so find Stop as a pointer does: the rightmost spot in the bar's row that takes clicks.
    const stop = async () =>
      page.evaluate(() => {
        const y = innerHeight - 38;
        for (let x = innerWidth / 2 + 280; x > innerWidth / 2; x -= 4)
          if (document.elementFromPoint(x, y)?.hasAttribute("data-vixi-overlay"))
            return { x: x - 12, y };
        return null;
      });
    await until(async () => !!(await stop()), 5000);
    const at = (await stop())!;
    await page.mouse.click(at.x, at.y);
    expect(textOf(await running)).toContain("user_stopped");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(textOf(await call("chrome_snapshot", { tab }))).toContain("user_stopped");
    await vixi.worker.evaluate((id) => chrome.tabs.remove(Number(id)), tab);
  });

  it("stops watching for popups when a click is cut short", async () => {
    const { tab } = JSON.parse(textOf(await ok("chrome_open", { url: `${siteOrigin}/form` })));
    await vixi.worker.evaluate(() => {
      const g = globalThis as unknown as { watching: Set<unknown> };
      g.watching = new Set();
      const ev = chrome.tabs.onCreated as unknown as Record<string, (f: unknown) => void>;
      const { addListener: add, removeListener: remove } = ev;
      ev.addListener = (f) => (g.watching.add(f), add!.call(ev, f));
      ev.removeListener = (f) => (g.watching.delete(f), remove!.call(ev, f));
    });
    const watching = () =>
      vixi.worker.evaluate(
        () => (globalThis as unknown as { watching: Set<unknown> }).watching.size,
      );
    const click = call("chrome_act", { tab, kind: "click", selector: "#greet" });
    const page = vixi.ctx.pages().find((p) => p.url().endsWith("/form"))!;
    await page.waitForFunction(() => document.getElementById("out")!.textContent === "Hello, ");
    expect(await watching()).toBe(1);
    await vixi.worker.evaluate(
      (id) =>
        chrome.scripting.executeScript({
          target: { tabId: Number(id) },
          func: () => void chrome.runtime.sendMessage({ type: "vixi:ui", action: "stop" }),
        }),
      tab,
    );
    expect(textOf(await click)).toContain("user_stopped");
    await until(async () => (await watching()) === 0, 2000);
    await vixi.worker.evaluate((id) => chrome.tabs.remove(Number(id)), tab);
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
