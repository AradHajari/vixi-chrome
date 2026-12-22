import { afterEach, describe, expect, it, vi } from "vitest";
import { RELEASE_MS, VixiSession } from "../src/background/session";

describe("VixiSession after a service worker restart", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("closing the last restored tab still forgets it and unregisters the overlay script", async () => {
    vi.useFakeTimers();
    const unregister = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", {
      // Chrome fires onRemoved once the tab is gone: looking it up fails.
      tabs: { get: async () => Promise.reject(new Error("No tab with id: 5")) },
      scripting: {
        registerContentScripts: async () => undefined,
        unregisterContentScripts: unregister,
      },
    });
    const store = new Map<string, unknown>([
      [
        "vixiSession",
        [
          {
            tabId: 5,
            state: "active",
            opened: true,
            prevGroup: -1,
            prevIndex: 0,
            prevWindow: 1,
            lastCall: Date.now(),
          },
        ],
      ],
    ]);
    const kv = {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k),
    };
    const session = new VixiSession(
      kv as never,
      { pin: () => undefined, unpin: () => undefined } as never,
    );
    // The first event after the restart is the tab closing: nothing has called load() yet.
    await session.onTabRemoved(5);
    expect(store.get("vixiSession")).toEqual([]);
    expect(unregister).toHaveBeenCalled();
  });

  it("Stop lets go of the debugger at once, and handing back keeps it attached again", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id }), sendMessage: async () => undefined },
      scripting: {
        registerContentScripts: async () => undefined,
        unregisterContentScripts: async () => undefined,
      },
    });
    const rec = {
      tabId: 5,
      state: "active",
      opened: true,
      prevGroup: -1,
      prevIndex: 0,
      prevWindow: 1,
      lastCall: Date.now(),
    };
    const store = new Map<string, unknown>([["vixiSession", [rec]]]);
    const kv = {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k),
    };
    const pinned = new Set<number>();
    const detached: number[] = [];
    const cdp = {
      pin: (id: number) => void pinned.add(id),
      unpin: (id: number) => void pinned.delete(id),
      detach: async (id: number) => void detached.push(id),
      clearCancelled: () => undefined,
    };
    const session = new VixiSession(kv as never, cdp as never);
    await session.assertNotUsers(5);
    await session.stop(5);
    // Every tool asks first, closing the tab included.
    await expect(session.assertNotUsers(5)).rejects.toMatchObject({ code: "user_stopped" });
    expect(detached).toEqual([5]);
    expect(pinned.has(5)).toBe(false);
    await session.handback(5);
    expect(pinned.has(5)).toBe(true);
  });

  const fresh = () => {
    const store = new Map<string, unknown>();
    const kv = {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k),
    };
    const cdp = {
      pin: () => undefined,
      unpin: () => undefined,
      detach: async () => undefined,
      ensure: async () => true,
      userCancelled: () => false,
      sweep: async () => undefined,
    };
    return new VixiSession(kv as never, cdp as never);
  };

  it("parallel calls on a new tab adopt it once, into one Vixi group", async () => {
    vi.useFakeTimers();
    const groups: number[] = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1, index: 0, groupId: -1 }),
        sendMessage: async () => undefined,
        group: async () => {
          groups.push(groups.length + 100);
          return groups.at(-1);
        },
      },
      tabGroups: {
        query: async () => groups.map((id) => ({ id })),
        update: async () => undefined,
      },
      scripting: {
        registerContentScripts: async () => undefined,
        unregisterContentScripts: async () => undefined,
      },
    });
    const session = fresh();
    await Promise.all([session.enter(5), session.enter(5), session.enter(6)]);
    expect(session.get(5)!.prevGroup).toBe(-1);
    expect(groups).toHaveLength(2); // a new group for the first tab, the second tab joins it
  });

  it("a call that runs longer than the release time keeps its tab until it ends", async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: async (id: number) => ({ id, windowId: 1, index: 0 }),
        sendMessage: async (_id: number, m: unknown) => void sent.push(m),
      },
      scripting: {
        registerContentScripts: async () => undefined,
        unregisterContentScripts: async () => undefined,
      },
    });
    const session = fresh();
    await session.enter(5);
    const link = session.link(5, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1000);
    await session.sweep();
    expect(session.stateOf(5)).toBe("active");
    link.done();
    session.leave(5);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1000);
    expect(session.get(5)).toBeUndefined();
  });
});
