import { afterEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../src/background/workspace";

// The user is looking at tab 10; Vixi opened 20 and 30.
function setup() {
  const store = new Map<string, unknown>();
  const kv = {
    get: async <T>(k: string) => store.get(k) as T | undefined,
    set: async (k: string, v: unknown) => void store.set(k, v),
    remove: async (k: string) => void store.delete(k),
  };
  const open = new Set([10, 20, 30]);
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) =>
        open.has(id) ? { id, windowId: 1, active: id === 10 } : Promise.reject(new Error("no tab")),
      query: async () => [{ id: 10, windowId: 1, active: true }],
      sendMessage: async () => undefined,
    },
  });
  const cdp = {
    pin: () => undefined,
    unpin: () => undefined,
    detach: async () => undefined,
    ensure: async () => true,
  };
  const ws = new Workspace(kv as never, cdp as never);
  return { ws, open };
}

describe("a tool called without a tab", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps every owned tab when two are entered concurrently", async () => {
    const { ws } = setup();
    await Promise.all([
      ws.enter(20, { opened: await chrome.tabs.get(20) }),
      ws.enter(30, { opened: await chrome.tabs.get(30) }),
    ]);
    expect([...(await ws.ownedIds())].sort()).toEqual([20, 30]);
  });

  it("uses the workspace's current tab, then its newest open owned tab, never the user's active tab", async () => {
    const { ws, open } = setup();
    await ws.enter(20, { opened: await chrome.tabs.get(20) });
    await ws.enter(30, { opened: await chrome.tabs.get(30) });
    await ws.setCurrent(30);
    expect((await ws.resolveTab(undefined)).id).toBe(30);
    open.delete(30);
    await ws.onTabRemoved(30);
    expect((await ws.resolveTab(undefined)).id).toBe(20);
  });

  it("refuses rather than act in the tab the user is looking at", async () => {
    const { ws } = setup();
    await expect(ws.resolveTab(undefined)).rejects.toMatchObject({ code: "no_tab" });
  });
});
