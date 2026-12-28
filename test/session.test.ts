import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSE_MS, RELEASE_MS, STOP_MS, UNGROUP_MS, Workspace } from "../src/background/workspace";

function makeWorkspace(initial?: unknown) {
  const store = new Map<string, unknown>(initial ? [["vixiWorkspace", initial]] : []);
  const kv = {
    get: async <T>(k: string) => store.get(k) as T | undefined,
    set: async (k: string, v: unknown) => void store.set(k, v),
    remove: async (k: string) => void store.delete(k),
  };
  const pinned = new Set<number>();
  const detached: number[] = [];
  const cleared: number[] = [];
  const cdp = {
    pin: (id: number) => void pinned.add(id),
    unpin: (id: number) => void pinned.delete(id),
    detach: async (id: number): Promise<void> => void detached.push(id),
    detachAll: async () => undefined,
    clearBlock: (id: number) => void cleared.push(id),
    ensure: async () => true,
    sweep: async () => undefined,
    listen: () => () => undefined,
  };
  return { ws: new Workspace(kv as never, cdp as never), cdp, store, pinned, detached, cleared };
}

/** Tabs and their groups in one window. `at`: what is special about a tab. */
function fakeWindow(at: Record<number, Partial<chrome.tabs.Tab> & { asks?: boolean }> = {}) {
  const groupOf = new Map<number, number>();
  const titles = new Map([[70, "Reading"]]); // a group of the user's own
  const closed: number[] = [];
  const tab = (id: number) => ({
    ...{ id, windowId: 1, groupId: groupOf.get(id) ?? -1, url: `https://shop.example/${id}` },
    ...at[id],
  });
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) =>
        closed.includes(id) ? Promise.reject(new Error(`No tab with id: ${id}`)) : tab(id),
      query: async ({ groupId }: { groupId?: number } = {}) =>
        [...groupOf].filter(([, g]) => groupId == null || g === groupId).map(([id]) => tab(id)),
      sendMessage: async () => undefined,
      group: async ({ tabIds, groupId = 100 }: { tabIds: number[]; groupId?: number }) => {
        for (const id of tabIds) groupOf.set(id, groupId);
        return groupId;
      },
      ungroup: async (id: number) => void groupOf.delete(id),
      remove: async (id: number) => {
        groupOf.delete(id);
        closed.push(id);
      },
    },
    tabGroups: {
      get: async (id: number) => ({ id, title: titles.get(id) }),
      query: async ({ title }: { title: string }) =>
        [...titles].filter(([, t]) => t === title).map(([id]) => ({ id })),
      update: async (id: number, { title }: { title: string }) => void titles.set(id, title),
    },
    scripting: {
      executeScript: async ({ target }: { target: { tabId: number } }) => [
        { result: !!at[target.tabId]?.asks },
      ],
    },
  });
  return { groupOf, titles, closed };
}

describe("Workspace lifecycle, isolation, and user controls", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("prunes closed tabs on restore after a service-worker restart and clears currentTabId", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      tabs: { get: async () => Promise.reject(new Error("No tab with id: 5")) },
    });
    const { ws, store } = makeWorkspace({
      currentTabId: 5,
      tabs: [{ tabId: 5, owned: true, state: "active", attached: true, lastCall: Date.now() }],
    });
    await ws.onTabRemoved(5);
    expect(store.get("vixiWorkspace")).toEqual({ currentTabId: null, tabs: [] });
  });

  it("counts a tab that Vixi has let go of as one that changed hands", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id }), sendMessage: async () => undefined },
    });
    const { ws } = makeWorkspace({
      currentTabId: 5,
      tabs: [{ tabId: 5, owned: true, state: "active", attached: true, lastCall: Date.now() }],
    });
    await ws.assertAllowed(5);
    const { turns } = ws;
    await ws.release(5, "idle");
    expect(ws.turns).toBeGreaterThan(turns);
  });

  it("Stop detaches debugger immediately; Hand back and Dismiss both clear CDP blocks", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1 }),
        sendMessage: async () => undefined,
      },
    });
    const { ws, pinned, detached, cleared } = makeWorkspace({
      currentTabId: 5,
      tabs: [{ tabId: 5, owned: true, state: "active", attached: true, lastCall: Date.now() }],
    });
    await ws.assertAllowed(5);
    await ws.stop(5);
    await expect(ws.assertAllowed(5)).rejects.toMatchObject({ code: "user_stopped" });
    expect(detached).toEqual([5]);
    expect(pinned.has(5)).toBe(false);

    await ws.handback(5);
    expect(cleared).toEqual([5]);
    expect(pinned.has(5)).toBe(true);
    await expect(ws.assertAllowed(5)).resolves.toBeUndefined();

    // Stop expiry cleanly unblocks without an infinite re-stop loop.
    await ws.stop(5);
    await vi.advanceTimersByTimeAsync(STOP_MS + 100);
    await expect(ws.assertAllowed(5)).resolves.toBeUndefined();

    // Dismiss clears block and detaches overlay while remembering Vixi still owns the tab.
    await ws.stop(5);
    await ws.dismiss(5);
    expect(cleared).toEqual([5, 5]);
    expect(ws.stateOf(5)).toBeNull();
    expect(ws.get(5)?.owned).toBe(true);
  });

  it("Take over lets go of the debugger at once, and holding the tab is not prolonged by calls that are refused", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1 }),
        sendMessage: async () => undefined,
      },
    });
    const { ws, pinned, detached } = makeWorkspace();
    await ws.enter(5);
    await ws.takeover(5);
    expect(detached).toEqual([5]);
    expect(pinned.has(5)).toBe(false);
    await expect(ws.enter(5)).rejects.toMatchObject({ code: "user_took_over" });

    await ws.handback(5);
    await ws.stop(5);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(STOP_MS / 3);
      ws.leave(5); // a refused call ends too
    }
    expect(ws.stateOf(5)).toBeNull();
  });

  it("groups owned tabs into one Vixi group per window even under parallel calls, and never yanks user tabs", async () => {
    vi.useFakeTimers();
    const groups: Array<{ id: number; windowId: number }> = [];
    const groupOf = new Map<number, number>();
    const groupedCalls: Array<{ tabIds: number[]; groupId?: number; windowId?: number }> = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({
          id,
          windowId: 4,
          index: 0,
          groupId: groupOf.get(id) ?? -1,
        }),
        query: async ({ groupId }: { groupId?: number } = {}) =>
          [...groupOf]
            .filter(([, g]) => groupId == null || g === groupId)
            .map(([id, g]) => ({ id, windowId: 4, groupId: g })),
        sendMessage: async () => undefined,
        group: async (opts: {
          tabIds: number[];
          groupId?: number;
          createProperties?: { windowId: number };
        }) => {
          groupedCalls.push({
            tabIds: opts.tabIds,
            groupId: opts.groupId,
            windowId: opts.createProperties?.windowId,
          });
          if (opts.groupId != null) {
            for (const tid of opts.tabIds) groupOf.set(tid, opts.groupId);
            return opts.groupId;
          }
          const id = 100 + groups.length;
          groups.push({ id, windowId: opts.createProperties!.windowId });
          for (const tid of opts.tabIds) groupOf.set(tid, id);
          return id;
        },
      },
      tabGroups: {
        query: async ({ windowId }: { windowId: number }) =>
          groups.filter((g) => g.windowId === windowId),
        update: async () => undefined,
      },
    });
    const { ws } = makeWorkspace();
    // Parallel owned tabs create exactly one group in window 4.
    await Promise.all([
      ws.enter(5, { owned: true }),
      ws.enter(5, { owned: true }),
      ws.enter(6, { owned: true }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groupedCalls[0]).toEqual({ tabIds: [5], groupId: undefined, windowId: 4 });
    expect(groupedCalls[1]).toEqual({ tabIds: [6], groupId: 100, windowId: undefined });

    // Explicitly targeting a user tab never moves it into any tab group.
    groupedCalls.length = 0;
    await ws.enter(99, { owned: false });
    expect(groupedCalls).toEqual([]);
    expect(ws.get(99)?.owned).toBeFalsy();
    expect(ws.stateOf(99)).toBe("active");
  });

  it("takes a tab nobody used for half an hour out of the group, and puts it back on the next call", async () => {
    vi.useFakeTimers();
    const { groupOf } = fakeWindow();
    const { ws } = makeWorkspace();
    for (const id of [5, 6, 7]) {
      await ws.enter(id, { owned: true, kept: true });
      ws.leave(id);
    }
    groupOf.set(7, 70); // the user has put this one away
    await vi.advanceTimersByTimeAsync(UNGROUP_MS - 60_000);
    await ws.enter(6);
    ws.leave(6);
    await ws.sweep();
    expect(groupOf.get(5)).toBe(100);
    await vi.advanceTimersByTimeAsync(60_000);
    await ws.sweep();
    expect([...groupOf]).toEqual([
      [6, 100],
      [7, 70],
    ]);

    await ws.enter(5);
    expect(groupOf.get(5)).toBe(100);
    expect(ws.get(5)?.owned).toBe(true);
  });

  it("closes a tab that was only read once it is not used for five minutes, and says so when it is asked for", async () => {
    vi.useFakeTimers();
    const { closed } = fakeWindow();
    const { ws, store } = makeWorkspace();
    const use = async (id: number, session: string, more = {}) => {
      await ws.enter(id, { owned: true, session, ...more });
      ws.leave(id);
      await vi.advanceTimersByTimeAsync(10);
    };
    for (const id of [1, 2, 3]) await use(id, "a");
    await use(4, "a", { kept: true }); // clicked or typed in
    await use(5, "b"); // all that another agent has
    await use(6, "a");
    await ws.enter(7); // the user's
    ws.leave(7);
    await ws.onTabActivated(3, 1); // the user has looked at it
    await vi.advanceTimersByTimeAsync(CLOSE_MS - 60_000);
    await use(2, "a");
    await ws.sweep();
    expect(closed).toEqual([]);

    await vi.advanceTimersByTimeAsync(60_000);
    await ws.sweep();
    expect(closed).toEqual([1, 6]);
    await vi.advanceTimersByTimeAsync(CLOSE_MS);
    await ws.sweep();
    expect(closed).toEqual([1, 6]); // 2 is the last one that its agent used

    const again = makeWorkspace(store.get("vixiWorkspace")).ws; // the service worker has restarted
    await expect(again.resolveTab("6")).rejects.toMatchObject({
      code: "no_tab",
      message: expect.stringMatching(/^no tab 6: Vixi closed it.*open https:\/\/shop\.example\/6 /),
    });
  });

  it("closes no tab that the user has moved, plays sound or would ask before it closes", async () => {
    vi.useFakeTimers();
    const at = {
      1: { active: false, pinned: true },
      2: { audible: true },
      3: { asks: true },
      5: { active: false },
    };
    const { groupOf, closed } = fakeWindow(at);
    const { ws } = makeWorkspace();
    for (const id of [1, 2, 3, 4, 5, 6, 7]) {
      await ws.enter(id, { owned: true });
      ws.leave(id);
      await vi.advanceTimersByTimeAsync(10);
    }
    groupOf.set(4, 70);
    at[5].active = true;
    await vi.advanceTimersByTimeAsync(CLOSE_MS);
    await ws.sweep();
    expect(closed).toEqual([6]);
    // Nor later, when it is an ordinary tab again.
    at[5].active = false;
    await ws.sweep();
    expect(closed).toEqual([6]);
  });

  it("leaves a tab open that a call has come to while it was about to be closed", async () => {
    vi.useFakeTimers();
    const { closed } = fakeWindow();
    const { ws } = makeWorkspace();
    for (const id of [1, 2]) {
      await ws.enter(id, { owned: true, kept: id === 2 });
      ws.leave(id);
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(CLOSE_MS);
    let answer: (frames: unknown[]) => void = () => undefined;
    chrome.scripting.executeScript = (() => new Promise((r) => (answer = r))) as never;
    const sweeping = ws.sweep();
    await vi.advanceTimersByTimeAsync(0);
    await ws.enter(1);
    answer([{ result: false }]);
    await sweeping;
    expect(closed).toEqual([]);
  });

  it("takes the tabs of before a restart out of the group in time, and closes none of them", async () => {
    vi.useFakeTimers();
    const { groupOf, titles, closed } = fakeWindow();
    titles.set(100, "Vixi");
    groupOf.set(1, 100).set(2, 100).set(3, 70);
    const { ws } = makeWorkspace();
    await ws.sweep();
    await vi.advanceTimersByTimeAsync(CLOSE_MS);
    await ws.sweep();
    expect([...groupOf.keys()]).toEqual([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(UNGROUP_MS);
    await ws.sweep();
    expect([...groupOf]).toEqual([[3, 70]]);
    expect(closed).toEqual([]);
  });

  it("keeps a tab active during a long-running call and retains ownership after idle release", async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1, index: 0 }),
        sendMessage: async (_id: number, m: unknown) => void sent.push(m),
      },
    });
    const { ws } = makeWorkspace();
    await ws.enter(5, { owned: true });
    const link = ws.link(5, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1000);
    await ws.sweep();
    expect(ws.stateOf(5)).toBe("active");
    link.done();
    ws.leave(5);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1000);
    expect(ws.stateOf(5)).toBeNull();
    expect(ws.get(5)?.owned).toBe(true);
    expect(sent).toContainEqual({ type: "vixi:overlay", op: "remove" });
  });

  it("ignores unrelated user tabs on onTabUpdated without touching them", async () => {
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id, windowId: 1 }), sendMessage },
    });
    const { ws } = makeWorkspace();
    await ws.load();
    await ws.onTabUpdated(77, { status: "complete" });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("aborts in-flight linked calls immediately when their tab closes (except abortOnClose: false)", async () => {
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1 }),
        sendMessage: async () => undefined,
      },
    });
    const { ws } = makeWorkspace();
    await ws.enter(5, { owned: true });
    const normal = ws.link(5, new AbortController().signal);
    const closing = ws.link(5, new AbortController().signal, { abortOnClose: false });
    await ws.onTabRemoved(5);
    expect(normal.signal.aborted).toBe(true);
    expect((normal.signal.reason as { code?: string })?.code).toBe("no_tab");
    expect(closing.signal.aborted).toBe(false);
    normal.done();
    closing.done();
  });

  it("a call that starts while the tab is being released keeps the tab, its debugger and its indicator", async () => {
    const sent: Array<{ op: string }> = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1 }),
        sendMessage: async (_id: number, m: { op: string }) => void sent.push(m),
      },
    });
    for (const owned of [true, false]) {
      const { ws, cdp, pinned } = makeWorkspace();
      await ws.enter(5, { owned });
      let detach: () => void = () => undefined;
      cdp.detach = () => new Promise<void>((r) => (detach = r));
      const releasing = ws.release(5);
      await vi.waitFor(() => expect(ws.stateOf(5)).toBeNull());
      await ws.enter(5);
      detach();
      await releasing;
      expect(ws.stateOf(5)).toBe("active");
      expect(pinned.has(5)).toBe(true);
      expect(sent.at(-1)).toMatchObject({ op: "set", state: "active" });
    }
  });

  it("says what the agent does for a moment longer than it takes, in words that hold no secret", async () => {
    vi.useFakeTimers();
    fakeWindow();
    const { ws } = makeWorkspace();
    await ws.enter(5);
    expect(ws.doing(5)).toBeUndefined();
    await ws.cursor(5, { action: "click", labelKey: "click", labelArg: "Tea", x: 1, y: 1 });
    expect(ws.doing(5)).toBe("Clicking Tea");
    await vi.advanceTimersByTimeAsync(2500);
    expect(ws.doing(5)).toBeUndefined();

    await ws.status(5, "reading");
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws.doing(5)).toBe("Reading the page");
    await ws.status(5);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.doing(5)).toBe("Reading the page");
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.doing(5)).toBeUndefined();
  });

  it("a page that does not answer holds a cursor update once, not once per retry", async () => {
    vi.useFakeTimers();
    const executeScript = vi.fn(async () => []);
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1 }),
        sendMessage: async () => undefined,
      },
      scripting: { executeScript },
    });
    const { ws } = makeWorkspace();
    await ws.enter(5);
    (chrome.tabs as unknown as { sendMessage: unknown }).sendMessage = () =>
      new Promise(() => undefined);
    const shown = ws.cursor(5, { action: "click", x: 1, y: 1 });
    await vi.advanceTimersByTimeAsync(800);
    expect(await shown).toBe(0);
    expect(executeScript).not.toHaveBeenCalled();
  });
});
