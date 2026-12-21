import { afterEach, describe, expect, it, vi } from "vitest";
import { VixiSession } from "../src/background/session";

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
      scripting: { registerContentScripts: async () => undefined, unregisterContentScripts: unregister },
    });
    const store = new Map<string, unknown>([
      [
        "vixiSession",
        [{ tabId: 5, state: "active", opened: true, prevGroup: -1, prevIndex: 0, prevWindow: 1, lastCall: Date.now(), since: Date.now(), calls: 1 }],
      ],
    ]);
    const kv = {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k),
    };
    const session = new VixiSession(kv as never, { pin: () => undefined, unpin: () => undefined } as never);
    // The first event after the restart is the tab closing: nothing has called load() yet.
    await session.onTabRemoved(5);
    expect(store.get("vixiSession")).toEqual([]);
    expect(unregister).toHaveBeenCalled();
  });

  it("Stop lets go of the debugger at once, and handing back keeps it attached again", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id }), sendMessage: async () => undefined },
      scripting: { registerContentScripts: async () => undefined, unregisterContentScripts: async () => undefined },
    });
    const rec = { tabId: 5, state: "active", opened: true, prevGroup: -1, prevIndex: 0, prevWindow: 1, lastCall: Date.now(), since: Date.now(), calls: 1 };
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
    await session.stop(5);
    expect(detached).toEqual([5]);
    expect(pinned.has(5)).toBe(false);
    await session.handback(5);
    expect(pinned.has(5)).toBe(true);
  });
});
