import { afterEach, describe, expect, it, vi } from "vitest";
import { RELEASE_MS, STOP_MS, Workspace } from "../src/background/workspace";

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
    detach: async (id: number) => void detached.push(id),
    detachAll: async () => undefined,
    clearBlock: (id: number) => void cleared.push(id),
    ensure: async () => true,
    sweep: async () => undefined,
    listen: () => () => undefined,
  };
  return { ws: new Workspace(kv as never, cdp as never), store, pinned, detached, cleared };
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
    expect(ws.isOwned(5)).toBe(true);
  });

  it("groups owned tabs into one Vixi group per window even under parallel calls, and never yanks user tabs", async () => {
    vi.useFakeTimers();
    const groups: Array<{ id: number; windowId: number }> = [];
    const groupedCalls: Array<{ tabIds: number[]; groupId?: number; windowId?: number }> = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 4, index: 0, groupId: -1 }),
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
          if (opts.groupId != null) return opts.groupId;
          const id = 100 + groups.length;
          groups.push({ id, windowId: opts.createProperties!.windowId });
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
    expect(ws.isOwned(99)).toBe(false);
    expect(ws.stateOf(99)).toBe("active");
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
    expect(ws.isOwned(5)).toBe(true);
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
});
