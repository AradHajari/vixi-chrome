import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultDeviceName, detectBrowser } from "../src/background/config";
import { ToolError } from "../src/background/dispatcher";
import { createChromeTools } from "../src/background/tools/index";
import { CdpDialogOpen, CdpManager } from "../src/background/tools/cdp";
import { heldButtons } from "../src/background/tools/extra";
import { Workspace } from "../src/background/workspace";
import { extensionOrComputer } from "../src/mcp/bridge";
import { chromeTools } from "../src/mcp/tools";

const origChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  if (origChrome === undefined) delete (globalThis as { chrome?: unknown }).chrome;
  else (globalThis as { chrome?: unknown }).chrome = origChrome;
});

// Minimal valid 2x2 JPEG (SOF0 frame header has width=2, height=2) for testing captureTab scaling & validation.
const VALID_2X2_JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03, 0x01, 0x22,
  0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]).toString("base64");

function makeFakeEnv(opts: {
  detachOnSend?: (method: string, params: Record<string, unknown>, count: number) => boolean;
  reattachBetweenSends?: (
    method: string,
    params: Record<string, unknown>,
    count: number,
  ) => boolean;
  hasDebugger?: boolean;
  browserName?: string;
  captureTab?: (tabId: number, o?: unknown) => Promise<string>;
  captureVisibleTab?: () => Promise<string>;
  tabUrls?: string[];
}) {
  let detachCb: ((src: { tabId?: number }, reason: string) => void) | undefined;
  let sendCount = 0;
  let tabGetCount = 0;
  const scriptActions: string[] = [];
  const cdpSent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const attach = vi.fn(async () => undefined);
  const sendCommand = vi.fn(
    async (src: { tabId?: number }, method: string, params: Record<string, unknown> = {}) => {
      if (
        !/^(Page|Runtime|Network|Log|Emulation)\.enable|Emulation\.setFocusEmulationEnabled$/.test(
          method,
        )
      ) {
        sendCount += 1;
        if (opts.reattachBetweenSends?.(method, params, sendCount)) {
          // Simulate Chrome detaching silently right before this command without a reject yet;
          // detach callback fires, then the next send must NOT auto-reattach mid-action.
          detachCb?.(src, "canceled_by_user");
        }
        if (opts.detachOnSend?.(method, params, sendCount)) {
          detachCb?.(src, "target_closed");
          throw new Error("Detached while handling command.");
        }
        cdpSent.push({ method, params });
        if (method === "Runtime.evaluate") return { result: { value: "42" } };
      }
      return {};
    },
  );
  const debuggerApi =
    opts.hasDebugger === false
      ? undefined
      : {
          attach,
          detach: vi.fn(async () => undefined),
          sendCommand,
          onDetach: {
            addListener: (fn: (src: { tabId?: number }, reason: string) => void) => {
              detachCb = fn;
            },
          },
          onEvent: { addListener: () => undefined },
        };

  const executeScript = vi.fn(async (req: { args?: unknown[]; func?: () => unknown }) => {
    if (Array.isArray(req.args) && typeof req.args[0] === "string") {
      const fn = req.args[0];
      scriptActions.push(fn);
      if (fn === "focus")
        return [
          {
            frameId: 0,
            result: JSON.stringify({ editable: true, tag: "input", ref: "e1", before: "" }),
          },
        ];
      if (fn === "focused")
        return [{ frameId: 0, result: JSON.stringify({ name: "Email", at: { x: 100, y: 100 } }) }];
      if (fn === "top")
        return [{ frameId: 0, result: JSON.stringify({ moved: false, pane: null }) }];
      if (fn === "resolve" || fn === "find" || fn === "aim")
        return [
          {
            frameId: 0,
            result: JSON.stringify({
              ref: "e1",
              x: 100,
              y: 100,
              width: 100,
              height: 30,
              tag: "input",
              in_viewport: true,
              covered: null,
              control: "text",
            }),
          },
        ];
      if (fn === "state") return [{ frameId: 0, result: JSON.stringify({ value: "a" }) }];
      if (fn === "activity")
        return [
          { frameId: 0, result: JSON.stringify({ appeared: [], changed: false, kinds: {} }) },
        ];
      if (fn === "busy" || fn === "scripted") return [{ frameId: 0, result: "{}" }];
      return [{ frameId: 0, result: JSON.stringify({ ok: true }) }];
    }
    if (typeof req.func === "function") return [{ frameId: 0, result: 752 }];
    return [{ frameId: 0, result: undefined }];
  });

  (globalThis as { chrome?: unknown }).chrome = {
    ...(debuggerApi ? { debugger: debuggerApi } : {}),
    tabs: {
      get: vi.fn(async (id: number) => {
        const urls = opts.tabUrls;
        const url =
          urls && urls.length > 0
            ? urls[Math.min(tabGetCount++, urls.length - 1)]!
            : id === 101
              ? "https://example.com/101"
              : "https://bank.example/202";
        return {
          id,
          windowId: 1,
          active: id === 202,
          url,
          title: `Tab ${id}`,
          width: 1128,
          status: "complete",
        };
      }),
      ...(opts.captureTab ? { captureTab: vi.fn(opts.captureTab) } : {}),
      ...(opts.captureVisibleTab ? { captureVisibleTab: vi.fn(opts.captureVisibleTab) } : {}),
    },
    scripting: {
      executeScript,
    },
    webNavigation: {
      getAllFrames: vi.fn(async () => [{ frameId: 0, url: "https://example.com/101" }]),
    },
  };

  const cdp = new CdpManager(debuggerApi as never);
  const workspace = {
    resolveTab: async (tab?: string | number) => ({
      id: Number(tab ?? 101),
      windowId: 1,
      active: Number(tab ?? 101) === 202,
      url: opts.tabUrls?.[0] ?? "https://example.com/101",
      title: "Tab 101",
      width: 1128,
      status: "complete",
    }),
    ownedIds: async () => new Set([101]),
    setCurrent: async () => undefined,
    link: (_id: number, signal: AbortSignal) => ({ signal, done: () => undefined }),
    assertAllowed: async () => undefined,
    enter: async () => undefined,
    leave: () => undefined,
    lock: async () => undefined,
    status: async () => undefined,
    cursor: async () => 0,
    still: async () => null,
    hide: async () => undefined,
    isOwned: () => true,
    stateOf: () => "active",
    load: async () => undefined,
    watchPopups: () => ({
      ready: Promise.resolve(),
      caught: () => false,
      collect: async () => [],
      stop: () => undefined,
    }),
  };
  const tools = createChromeTools({
    cdp,
    workspace: workspace as never,
    allowEvaluate: async () => true,
    browserName: opts.browserName ?? "chrome",
  });
  const ctx = { callId: "test-1", tool: "test", signal: new AbortController().signal };
  return { tools, ctx, scriptActions, cdpSent, attach, cdp, sendCommand, executeScript };
}

describe("Vixi Browser safety regressions (no silent replay, no cross-tab retry, no session reattach)", () => {
  it("browser.type returns outcome_unknown and never replays by script on a real mid-flight detach", async () => {
    const env = makeFakeEnv({
      detachOnSend: (method, params) => method === "Input.dispatchKeyEvent" && params.text === "b",
    });

    const err = await env.tools["browser.type"]!(
      { tab: "101", text: "abc", clear: false },
      env.ctx,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("outcome_unknown");
    expect(env.scriptActions).not.toContain("type");
  });

  it("binds a mutating action to one debugger session so a detach between commands never silently reattaches", async () => {
    let seen = 0;
    const env = makeFakeEnv({
      reattachBetweenSends: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.type === "keyUp") {
          seen += 1;
          return seen === 1;
        }
        return false;
      },
    });

    const err = await env.tools["browser.type"]!(
      { tab: "101", text: "ab", clear: false },
      env.ctx,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("outcome_unknown");
    expect(env.attach).toHaveBeenCalledTimes(1);
    expect(env.scriptActions).not.toContain("type");
  });

  it("commits before modifier keyDown or pointer move on browser.click so detach never replays by script", async () => {
    // Detach on the very first CDP input event (Shift keyDown or mouseMoved)
    for (const args of [
      { tab: "101", selector: "#btn", modifiers: ["Shift"] },
      { tab: "101", selector: "#btn" },
    ]) {
      const env = makeFakeEnv({
        detachOnSend: (_method, _params, count) => count === 1,
      });
      const err = await env.tools["browser.click"]!(args, env.ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).code).toBe("outcome_unknown");
      expect(env.scriptActions).not.toContain("click");
    }
  });

  it("returns outcome_unknown with no scripted replay on detach across press, drag, draw, mouse, and evaluate", async () => {
    const cases: Array<{
      tool: string;
      args: Record<string, unknown>;
      detachAt: (m: string, p: Record<string, unknown>, n: number) => boolean;
      forbiddenScript?: string;
    }> = [
      {
        tool: "browser.press",
        args: { tab: "101", key: "Enter" },
        detachAt: (_m, _p, n) => n === 1,
        forbiddenScript: "press",
      },
      {
        tool: "browser.drag",
        args: { tab: "101", from: { x: 10, y: 10 }, to: { x: 100, y: 100 }, steps: 2 },
        detachAt: (m, p) => m === "Input.dispatchMouseEvent" && p.type === "mouseReleased",
      },
      {
        tool: "browser.draw",
        args: {
          tab: "101",
          strokes: [
            [
              { x: 10, y: 10 },
              { x: 50, y: 50 },
            ],
          ],
        },
        detachAt: (m, p) => m === "Input.dispatchMouseEvent" && p.type === "mouseReleased",
      },
      {
        tool: "browser.mouse",
        args: { tab: "101", action: "down", x: 20, y: 20 },
        detachAt: (_m, _p, n) => n === 1,
      },
      {
        tool: "browser.evaluate",
        args: { tab: "101", expression: "1 + 1" },
        detachAt: (m) => m === "Runtime.evaluate",
      },
    ];

    for (const c of cases) {
      const env = makeFakeEnv({ detachOnSend: c.detachAt });
      const err = await env.tools[c.tool]!(c.args, env.ctx).catch((e: unknown) => e);
      expect(err, `${c.tool} should throw ToolError`).toBeInstanceOf(ToolError);
      expect((err as ToolError).code, `${c.tool} should return outcome_unknown`).toBe(
        "outcome_unknown",
      );
      if (c.forbiddenScript) expect(env.scriptActions).not.toContain(c.forbiddenScript);
    }
  });

  it("propagates failed modifier keyUp after a modified click succeeds", async () => {
    const env = makeFakeEnv({
      detachOnSend: (m, p) => m === "Input.dispatchKeyEvent" && p.type === "keyUp",
    });

    const err = await env.tools["browser.click"]!(
      { tab: "101", selector: "#btn", modifiers: ["Shift"] },
      env.ctx,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("outcome_unknown");
  });

  it("browser.fill stops immediately on outcome_unknown and does not write subsequent fields", async () => {
    const env = makeFakeEnv({
      detachOnSend: (method, params) => method === "Input.dispatchKeyEvent" && params.text === "b",
    });

    const err = await env.tools["browser.fill"]!(
      {
        tab: "101",
        fields: [
          { selector: "#a", value: "abc" },
          { selector: "#b", value: "second" },
        ],
      },
      env.ctx,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("outcome_unknown");
    expect(env.scriptActions).not.toContain("type");
  });

  it("browser.batch with continueOnError=true halts immediately on outcome_unknown instead of pressing Enter", async () => {
    const env = makeFakeEnv({
      detachOnSend: (method, params) => method === "Input.dispatchKeyEvent" && params.text === "b",
    });

    const res = (await env.tools["browser.batch"]!(
      {
        tab: "101",
        continueOnError: true,
        steps: [
          { tool: "browser.type", args: { text: "abc", clear: false } },
          { tool: "browser.press", args: { key: "Enter" } },
        ],
      },
      env.ctx,
    )) as { ok: boolean; results: Array<{ ok: boolean; error?: { code: string } }> };

    expect(res.ok).toBe(false);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.error?.code).toBe("outcome_unknown");
    expect(env.scriptActions).not.toContain("press");
  });

  it("reference-counts overlapping lockSession calls so out-of-order unlocks never strand a tab", async () => {
    const env = makeFakeEnv({});
    expect(await env.cdp.ensure(101)).toBe(true);
    const sid = env.cdp.sessionOf(101)!;

    // A locks, B locks, A unlocks first, then B unlocks.
    const unlockA = env.cdp.lockSession(101, sid);
    const unlockB = env.cdp.lockSession(101, sid);
    unlockA();

    // While B still holds the lock, detaching must prevent silent reattach.
    await env.cdp.detach(101);
    await expect(env.cdp.send(101, "Runtime.evaluate", { expression: "1" })).rejects.toThrow(
      /ended mid-action|unavailable/i,
    );

    // Once B releases (and next call pins the tab), ensure() reattaches cleanly.
    unlockB();
    env.cdp.pin(101);
    expect(await env.cdp.ensure(101)).toBe(true);

    // forget() also clears any active lock so a closed/forgotten tab never strands a reused ID.
    const sid2 = env.cdp.sessionOf(101)!;
    env.cdp.lockSession(101, sid2);
    env.cdp.forget(101);
    env.cdp.pin(101);
    expect(await env.cdp.ensure(101)).toBe(true);
  });

  it("tab closure during committed browser.type or browser.fill surfaces as outcome_unknown and halts continueOnError batch", async () => {
    for (const firstStep of [
      { tool: "browser.type", args: { text: "abc", clear: false } },
      { tool: "browser.fill", args: { fields: [{ selector: "#a", value: "abc" }] } },
    ]) {
      const linkAbort = new AbortController();
      const env = makeFakeEnv({});
      const baseImpl = env.sendCommand.getMockImplementation()!;
      env.sendCommand.mockImplementation(
        async (src: { tabId?: number }, method: string, params: Record<string, unknown> = {}) => {
          if (method === "Input.dispatchKeyEvent" && params.text === "b") {
            linkAbort.abort(new ToolError("no_tab", "tab 101 was closed"));
            await new Promise(() => undefined); // never resolves; outer abort race wins
          }
          return baseImpl(src, method, params);
        },
      );
      const tools = createChromeTools({
        cdp: env.cdp,
        workspace: {
          resolveTab: async (tab?: string | number) => ({
            id: Number(tab ?? 101),
            windowId: 1,
            active: false,
            url: "https://example.com/101",
            title: "Tab",
            width: 1128,
            status: "complete",
          }),
          ownedIds: async () => new Set([101, 102]),
          setCurrent: async () => undefined,
          link: (_id: number) => ({ signal: linkAbort.signal, done: () => undefined }),
          assertAllowed: async () => undefined,
          enter: async () => undefined,
          leave: () => undefined,
          lock: async () => undefined,
          status: async () => undefined,
          cursor: async () => 0,
          still: async () => null,
          hide: async () => undefined,
          isOwned: () => true,
          stateOf: () => "active",
          load: async () => undefined,
          watchPopups: () => ({
            ready: Promise.resolve(),
            caught: () => false,
            collect: async () => [],
            stop: () => undefined,
          }),
        } as never,
        allowEvaluate: async () => true,
        browserName: "chrome",
      });

      const res = (await tools["browser.batch"]!(
        {
          tab: "101",
          continueOnError: true,
          steps: [firstStep, { tool: "browser.press", args: { tab: "102", key: "Enter" } }],
        },
        env.ctx,
      )) as { ok: boolean; results: Array<{ ok: boolean; error?: { code: string } }> };

      expect(res.ok, firstStep.tool).toBe(false);
      expect(res.results, firstStep.tool).toHaveLength(1);
      expect(res.results[0]?.error?.code, firstStep.tool).toBe("outcome_unknown");
    }
  });

  it("browser.mouse clears held buttons across explicit detach and reattach", async () => {
    heldButtons.clear();
    const env = makeFakeEnv({});
    env.cdp.onDetach((tabId) => heldButtons.delete(tabId));

    await env.tools["browser.mouse"]!({ tab: "101", action: "down", x: 10, y: 10 }, env.ctx);
    expect(heldButtons.get(101)?.buttons).toBe(1);

    await env.cdp.detach(101);
    expect(heldButtons.has(101)).toBe(false);

    env.cdp.pin(101);
    const moveRes = (await env.tools["browser.mouse"]!(
      { tab: "101", action: "move", x: 40, y: 40 },
      env.ctx,
    )) as { buttons: number };
    expect(moveRes.buttons).toBe(0);
    const moves = env.cdpSent.filter(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved",
    );
    expect(moves.at(-1)?.params.buttons).toBe(0);
  });

  it("browser.draw treats a JS dialog opened by mouseReleased as a completed stroke", async () => {
    const env = makeFakeEnv({});
    const baseImpl = env.sendCommand.getMockImplementation()!;
    env.sendCommand.mockImplementation(
      async (src: { tabId?: number }, method: string, params: Record<string, unknown> = {}) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          throw new CdpDialogOpen({ type: "alert", message: "Saved" });
        }
        return baseImpl(src, method, params);
      },
    );

    const res = (await env.tools["browser.draw"]!(
      {
        tab: "101",
        strokes: [
          [
            { x: 10, y: 10 },
            { x: 40, y: 40 },
          ],
          [
            { x: 50, y: 50 },
            { x: 80, y: 80 },
          ],
        ],
      },
      env.ctx,
    )) as { drawn: boolean; strokes: number; points: number };

    expect(res.drawn).toBe(true);
    expect(res.strokes).toBe(1);
  });

  it("browser.select preserves outcome_unknown if Escape in closeList detaches mid-flight", async () => {
    const env = makeFakeEnv({
      detachOnSend: (m, p) => m === "Input.dispatchKeyEvent" && p.key === "Escape",
    });
    const baseImpl = env.executeScript.getMockImplementation()!;
    env.executeScript.mockImplementation(
      async (req: { args?: unknown[]; func?: () => unknown }) => {
        if (Array.isArray(req.args) && typeof req.args[0] === "string") {
          const fn = req.args[0];
          const parsed =
            typeof req.args[1] === "string"
              ? (JSON.parse(req.args[1]) as Record<string, unknown>)
              : {};
          if (fn === "resolve" || fn === "find" || fn === "aim") {
            if (parsed.want === "option" || parsed.opener)
              return [
                { frameId: 0, result: JSON.stringify({ error: "no_element", options: ["A"] }) },
              ];
            return [
              {
                frameId: 0,
                result: JSON.stringify({
                  ref: "e1",
                  x: 100,
                  y: 100,
                  width: 100,
                  height: 30,
                  tag: "div",
                  in_viewport: true,
                  covered: null,
                  control: "list",
                  open: true,
                }),
              },
            ];
          }
          if (fn === "list_open") return [{ frameId: 0, result: JSON.stringify({ open: true }) }];
          if (fn === "turn_list") return [{ frameId: 0, result: JSON.stringify({ moved: false }) }];
        }
        return baseImpl(req);
      },
    );

    const err = await env.tools["browser.select"]!(
      { tab: "101", selector: "#menu", value: "Missing" },
      env.ctx,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("outcome_unknown");
  });

  it("MCP server never replays a mid-action tab-closed failure on a previous owned tab", async () => {
    const calledTabs: Array<number | undefined> = [];
    const bridge = {
      state: { kind: "listening", port: 19989 },
      origin: "http://127.0.0.1:19989",
      devices: () => [
        {
          deviceId: "n1",
          label: "Chrome",
          browser: "chrome",
          online: true,
          tabs: [],
        },
      ],
      run: () => "run",
      waitForReturn: async () => undefined,
      waitForTabs: async () => true,
      invoke: async (_deviceId: string, tool: string, args: Record<string, unknown>) => {
        if (tool === "browser.open") {
          const next = args.url === "https://a.test" ? 101 : 102;
          return { ok: true, result: { tab: String(next), url: args.url } };
        }
        calledTabs.push(args.tab as number | undefined);
        // Simulate tab 102 closing mid-action (not pre-dispatch `no tab 102`)
        return {
          ok: false,
          result: { error: { code: "no_tab", message: "tab 102 was closed" } },
        };
      },
    };
    const store = {
      read: () => ({ defaultDeviceId: "n1" }),
      defaultDeviceId: () => "n1",
      setDefault: () => undefined,
    };
    const mcpTools = chromeTools({
      bridge: bridge as never,
      store: store as never,
      codes: {} as never,
      distPath: "/x/dist",
    });
    const openTool = mcpTools.find((t) => t.name === "chrome_open")!;
    const actTool = mcpTools.find((t) => t.name === "chrome_act")!;
    const sig = new AbortController().signal;
    await openTool.run({ url: "https://a.test" }, sig, "s1");
    await openTool.run({ url: "https://b.test" }, sig, "s1");

    const res = await actTool.run({ action: "click", selector: "#pay" }, sig, "s1");
    expect(res.isError).toBe(true);
    expect(calledTabs).toEqual([102]);
  });

  it("a session goes on in the browser that has its tab, also when another one is the default", async () => {
    const calls: string[] = [];
    let next = 101;
    const device = (deviceId: string) => ({
      deviceId,
      label: deviceId,
      online: true,
      // The other browser has a tab of the same number, which is not this session's.
      tabs: deviceId === "main" ? [{ tabId: 101, url: "https://bank.test", title: "" }] : [],
    });
    const bridge = {
      state: { kind: "listening", port: 19989 },
      devices: () => [device("main"), device("second")],
      run: () => "run",
      waitForReturn: async () => undefined,
      waitForTabs: async () => true,
      invoke: async (deviceId: string, tool: string, args: Record<string, unknown>) => {
        calls.push(`${deviceId} ${tool} ${args.tab ?? ""}`.trim());
        return { ok: true, result: tool === "browser.open" ? { tab: String(next++) } : {} };
      },
    };
    const tools = chromeTools({
      bridge: bridge as never,
      store: { read: () => ({ defaultDeviceId: "main" }) } as never,
      codes: {} as never,
      distPath: "/x/dist",
    });
    const run = (name: string, args: Record<string, unknown>, session = "s1") =>
      tools
        .find((t) => t.name === name)!
        .run(args, new AbortController().signal, session)
        .then(() => calls.at(-1));

    await run("chrome_open", { url: "https://a.test", deviceId: "second" });
    expect(await run("chrome_snapshot", {})).toBe("second browser.snapshot 101");
    expect(await run("chrome_snapshot", { tab: 101 })).toBe("second browser.snapshot 101");
    // Another session means the default browser's.
    expect(await run("chrome_snapshot", { tab: 101 }, "s2")).toBe("main browser.snapshot 101");
    // A new tab opens in the default browser, and is then the one this session means.
    expect(await run("chrome_open", { url: "https://b.test" })).toBe("main browser.open");
    expect(await run("chrome_snapshot", {})).toBe("main browser.snapshot 102");
    expect(await run("chrome_snapshot", { tab: "101" })).toBe("second browser.snapshot 101");
    expect(await run("chrome_snapshot", {})).toBe("second browser.snapshot 101");
    expect(await run("chrome_close", { tab: "101" })).toBe("second browser.close 101");
    expect(await run("chrome_snapshot", {})).toBe("main browser.snapshot 102");
  });

  it("nothing goes to another browser when the one that is meant has gone, or its steps mean several", async () => {
    const calls: string[] = [];
    const gone = new Set<string>();
    const silent = new Set<string>();
    let run1 = "1";
    const bridge = {
      state: { kind: "listening", port: 19989 },
      devices: () =>
        ["main", "second"].map((deviceId) => ({
          deviceId,
          label: deviceId,
          online: !gone.has(deviceId),
          tabs: [{ tabId: 7, title: "", url: "https://bank.test" }],
        })),
      run: (deviceId: string) => (silent.has(deviceId) ? undefined : run1),
      waitForReturn: async () => undefined,
      waitForTabs: async (deviceId: string) => !silent.has(deviceId),
      invoke: async (deviceId: string, tool: string, args: Record<string, unknown>) => {
        calls.push(`${deviceId} ${tool} ${args.tab ?? ""}`.trim());
        return { ok: true, result: tool === "browser.open" ? { tab: "7" } : { results: [] } };
      },
    };
    const tools = chromeTools({
      bridge: bridge as never,
      store: { read: () => ({ defaultDeviceId: "main" }) } as never,
      codes: {} as never,
      distPath: "/x/dist",
    });
    const run = async (name: string, args: Record<string, unknown>, session = "s1") => {
      calls.length = 0;
      const { signal } = new AbortController();
      const { content } = await tools.find((t) => t.name === name)!.run(args, signal, session);
      return calls.length ? calls.join() : (content[0] as { text: string }).text;
    };

    await run("chrome_open", { url: "https://a.test", deviceId: "second" });
    gone.add("second");
    for (const args of [{}, { tab: 7 }])
      expect(await run("chrome_snapshot", args)).toMatch(/^second is offline/);
    expect(await run("chrome_open", { url: "https://b.test" })).toBe("main browser.open");
    expect(await run("chrome_snapshot", {})).toBe("main browser.snapshot 7");
    gone.clear();

    const click = (args: object) => ({ tool: "click", args: { selector: "#pay", ...args } });
    const batch = (...steps: object[]) => run("chrome_batch", { steps }, "s2");
    await run("chrome_open", { url: "https://a.test", deviceId: "second" }, "s2");
    expect(await batch(click({ tab: 7 }))).toBe("second browser.batch 7");
    expect(await batch(click({ deviceId: "main", tab: 7 }))).toMatch(/^no_tab/);
    expect(await batch(click({ deviceId: "main" }), click({ deviceId: "second" }))).toMatch(
      /different browsers/,
    );
    expect(await batch(click({ deviceId: "nobody" }))).toMatch(/No paired browser/);

    // It was opened before the browser had said anything. Then that is started again, and has another tab 7.
    silent.add("main");
    await run("chrome_open", { url: "https://a.test" }, "s3");
    silent.clear();
    run1 = "2";
    expect(await run("chrome_snapshot", {}, "s3")).toMatch(/^no_tab/);
  });

  it("a call is for the browser that is meant once each has said which tabs it has", async () => {
    const calls: string[] = [];
    const shop = { title: "Shop", url: "https://shop.test" };
    const runs: Record<string, string> = { main: "1", second: "1" };
    const known: Record<string, { tabId: number; title: string; url: string; agent?: true }[]> = {
      second: [{ tabId: 7, ...shop }],
    };
    const bridge = {
      state: { kind: "listening", port: 19989 },
      devices: () =>
        ["main", "second"].map((deviceId) => {
          const tabs = known[deviceId] ?? [];
          return { deviceId, label: deviceId, online: true, tabs };
        }),
      run: (deviceId: string) => runs[deviceId],
      waitForReturn: async () => undefined,
      waitForTabs: async (deviceId: string) => {
        if (!known[deviceId]) {
          calls.push(`${deviceId} waited for`);
          known[deviceId] = [{ tabId: 5, ...shop }];
          runs[deviceId] += "+";
        }
        return true;
      },
      invoke: async (deviceId: string, tool: string, args: Record<string, unknown>) => {
        calls.push(`${deviceId} ${tool} ${args.tab ?? ""}`.trim());
        return { ok: true, result: tool === "browser.open" ? { tab: "8" } : {} };
      },
    };
    const tools = chromeTools({
      bridge: bridge as never,
      store: { read: () => ({ defaultDeviceId: "main" }) } as never,
      codes: {} as never,
      distPath: "/x/dist",
    });
    const run = async (name: string, args: Record<string, unknown>) => {
      calls.length = 0;
      await tools.find((t) => t.name === name)!.run(args, new AbortController().signal, "s1");
      return calls;
    };

    // Both have a shop: it is the default one's that is meant, though that has not said so yet.
    const inMain = ["main waited for", "main browser.snapshot 5"];
    expect(await run("chrome_snapshot", { tab: "Shop" })).toEqual(inMain);
    await run("chrome_open", { url: "https://a.test", deviceId: "second" });
    expect(await run("chrome_snapshot", {})).toEqual(["second browser.snapshot 8"]);
    // One that does not say what it has may have a shop too.
    delete known.main;
    const { waitForTabs } = bridge;
    bridge.waitForTabs = async (deviceId) => deviceId !== "main" && waitForTabs(deviceId);
    expect(await run("chrome_snapshot", { tab: "Shop" })).toEqual([]);
    // A number may be that of an agent's tab in another browser, but the default browser's own comes first.
    known.second = [{ tabId: 7, ...shop, agent: true }];
    expect(await run("chrome_snapshot", { tab: 7 })).toEqual([]);
    known.main = [{ tabId: 6, ...shop }];
    bridge.waitForTabs = async (deviceId) => deviceId !== "second";
    expect(await run("chrome_snapshot", { tab: 9 })).toEqual([]);
    expect(await run("chrome_snapshot", { tab: 6 })).toEqual(["main browser.snapshot 6"]);
    bridge.waitForTabs = waitForTabs;
    expect(await run("chrome_snapshot", { tab: 7 })).toEqual(["second browser.snapshot 7"]);
    // Both are started again. The session's tabs are gone, and no other is taken for one of them.
    delete known.main;
    delete known.second;
    expect(await run("chrome_snapshot", {})).toEqual(["second waited for", "main waited for"]);
  });

  it("browser.dialog returns not_allowed on Firefox/Zen where chrome.debugger is unavailable", async () => {
    const env = makeFakeEnv({ hasDebugger: false, browserName: "zen" });
    const err = await env.tools["browser.dialog"]!({ tab: "101", action: "accept" }, env.ctx).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("not_allowed");
  });

  it("browser.screenshot without debugger never calls captureVisibleTab and declines cleanly on Chromium", async () => {
    const captureVisibleTab = vi.fn(async () => `data:image/jpeg;base64,${VALID_2X2_JPEG_B64}`);
    const env = makeFakeEnv({ hasDebugger: false, captureVisibleTab });

    const err = await env.tools["browser.screenshot"]!({ tab: "101" }, env.ctx).catch(
      (e: unknown) => e,
    );

    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("not_allowed");
  });

  it("browser.screenshot uses tabs.captureTab by exact tabId on Firefox/Zen, skips scrolling to top on full_page, and rejects navigation mid-capture", async () => {
    const captureVisibleTab = vi.fn(async () => `data:image/jpeg;base64,${VALID_2X2_JPEG_B64}`);
    const captureTab = vi.fn(
      async (tabId: number) =>
        `data:image/jpeg;base64,${tabId === 101 ? VALID_2X2_JPEG_B64 : "AAAA"}`,
    );
    const env = makeFakeEnv({
      hasDebugger: false,
      browserName: "zen",
      captureTab,
      captureVisibleTab,
    });

    const res = (await env.tools["browser.screenshot"]!(
      { tab: "101", full_page: true },
      env.ctx,
    )) as { data: string; note?: string };

    expect(captureTab).toHaveBeenCalledWith(101, { format: "jpeg", quality: 75 });
    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(env.scriptActions).not.toContain("top");
    expect(res.data).toBe(VALID_2X2_JPEG_B64);
    expect(res.note).toMatch(/full_page/i);

    // Mid-capture navigation must reject rather than returning the wrong page's screenshot.
    const navEnv = makeFakeEnv({
      hasDebugger: false,
      browserName: "zen",
      captureTab,
      tabUrls: ["https://example.com/101", "https://other.example/redirect"],
    });
    const navErr = await navEnv.tools["browser.screenshot"]!({ tab: "101" }, navEnv.ctx).catch(
      (e: unknown) => e,
    );
    expect(navErr).toBeInstanceOf(ToolError);
    expect((navErr as ToolError).code).toBe("outcome_unknown");
  });
});

describe("cross-browser origins, Zen detection, overlay root wait, Spaces, and packaging", () => {
  it("accepts valid extension origins and rejects malformed, path, credential, or web origins", () => {
    expect(extensionOrComputer(undefined)).toBe(true);
    expect(extensionOrComputer("chrome-extension://abcdef")).toBe(true);
    expect(extensionOrComputer("moz-extension://1234-5678")).toBe(true);
    expect(extensionOrComputer("safari-web-extension://9999")).toBe(true);
    expect(extensionOrComputer("chrome-extension://")).toBe(false);
    expect(extensionOrComputer("moz-extension://abc/path")).toBe(false);
    expect(extensionOrComputer("moz-extension://user@abc")).toBe(false);
    expect(extensionOrComputer("chrome-extension://abc https://evil.test")).toBe(false);
    expect(extensionOrComputer("https://evil.example")).toBe(false);
    expect(extensionOrComputer("http://127.0.0.1:3000")).toBe(false);
  });

  it("detects real Zen 1.28b from runtime.getBrowserInfo ({ name: 'Firefox', zen: { version } })", () => {
    const realZenUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:162.0) Gecko/20100101 Firefox/162.0";
    const realZenInfo = { name: "Firefox", zen: { version: "1.28b" } };
    expect(detectBrowser(realZenUa, undefined, realZenInfo)).toBe("zen");
    expect(defaultDeviceName(realZenUa, undefined, realZenInfo)).toBe("Zen on macOS");
    expect(detectBrowser(realZenUa, undefined, { name: "Firefox" })).toBe("firefox");
    expect(defaultDeviceName(realZenUa, undefined, { name: "Firefox" })).toBe("Firefox on macOS");
  });

  it("ignores Vixi tab groups from hidden Zen Spaces instead of reusing them", async () => {
    const groups = [{ id: 50, windowId: 1, title: "Vixi" }];
    const groupCalls: Array<{ groupId?: number; createProperties?: { windowId: number } }> = [];
    (globalThis as { chrome?: unknown }).chrome = {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1, groupId: -1 }),
        // Group 50 belongs to another Space, so tabs.query({ groupId: 50 }) returns empty
        query: async () => [],
        sendMessage: async () => undefined,
        group: async (opts: {
          tabIds: number[];
          groupId?: number;
          createProperties?: { windowId: number };
        }) => {
          groupCalls.push({ groupId: opts.groupId, createProperties: opts.createProperties });
          return opts.groupId ?? 51;
        },
      },
      tabGroups: {
        query: async () => groups,
        update: async () => undefined,
      },
    };
    const mem = new Map<string, unknown>();
    const kv = {
      get: async <T>(k: string) => mem.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void mem.set(k, v),
      remove: async (k: string) => void mem.delete(k),
    };
    const cdp = {
      pin: () => undefined,
      unpin: () => undefined,
      detach: async () => undefined,
      detachAll: async () => undefined,
      clearBlock: () => undefined,
      ensure: async () => true,
      sweep: async () => undefined,
      listen: () => () => undefined,
    };
    const ws = new Workspace(kv as never, cdp as never);

    await ws.enter(9, { owned: true });
    expect(groupCalls).toEqual([{ groupId: undefined, createProperties: { windowId: 1 } }]);
  });

  it("builds a Firefox/Zen manifest with explicit CSP allowing ws://127.0.0.1 and no debugger permission", () => {
    const outDir = mkdtempSync(join(tmpdir(), "vixi-ff-manifest-"));
    try {
      execFileSync(process.execPath, [
        join(__dirname, "../scripts/build.mjs"),
        "--target=firefox",
        `--outdir=${outDir}`,
      ]);
      const m = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
      expect(m.permissions).not.toContain("debugger");
      expect(m.background).toEqual({ scripts: ["background.js"], type: "module" });
      expect(m.content_security_policy?.extension_pages).toBe("script-src 'self'");
      expect(m.browser_specific_settings?.gecko?.id).toBe("vixi-browser@tavix.dev");
      expect(m.browser_specific_settings?.gecko?.strict_min_version).toBe("140.0");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
