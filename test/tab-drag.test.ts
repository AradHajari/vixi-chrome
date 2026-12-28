// While the user drags a tab, Chrome refuses every change to its tabs and groups.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeTab, type ToolDeps } from "../src/background/tools/common";
import { UNGROUP_MS, Workspace } from "../src/background/workspace";

const TITLE = "Vixi";
let dragging = false;
let tabs: Map<number, chrome.tabs.Tab>;
let groups: Map<number, { id: number; windowId: number; title?: string }>;

/** A Chrome whose calls that change tabs fail during a drag, before they have done anything. */
function fakeChrome() {
  const change =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    async (...args: A): Promise<R> => {
      if (dragging)
        throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
      return fn(...args);
    };
  const tab = (id: number) => {
    const t = tabs.get(id);
    if (!t) throw new Error(`No tab with id: ${id}.`);
    return t;
  };
  const add = (windowId: number, active = false) => {
    const id = Math.max(0, ...tabs.keys()) + 1;
    const index = [...tabs.values()].filter((t) => t.windowId === windowId).length;
    const t = { id, windowId, index, active, groupId: -1, url: "" } as chrome.tabs.Tab;
    tabs.set(id, t);
    return t;
  };
  return {
    tabs: {
      get: async (id: number) => ({ ...tab(id) }),
      create: change(({ windowId }: { windowId: number }) => ({ ...add(windowId) })),
      remove: change((id: number) => void tabs.delete(tab(id).id!)),
      update: change((id: number) => {
        for (const t of tabs.values()) if (t.windowId === tab(id).windowId) t.active = t.id === id;
      }),
      group: change(
        (o: { tabIds: number[]; groupId?: number; createProperties?: { windowId: number } }) => {
          const id = o.groupId ?? 100 + groups.size;
          if (o.groupId == null) groups.set(id, { id, ...o.createProperties! });
          for (const t of o.tabIds) tab(t).groupId = id;
          return id;
        },
      ),
      query: async ({ groupId }: { groupId: number }) =>
        [...tabs.values()].filter((t) => t.groupId === groupId),
      ungroup: change((id: number) => void (tab(id).groupId = -1)),
      sendMessage: async () => undefined,
    },
    tabGroups: {
      get: async (id: number) => groups.get(id),
      query: async (q: { windowId?: number; title: string }) =>
        [...groups.values()].filter(
          (g) => g.title === q.title && (q.windowId == null || g.windowId === q.windowId),
        ),
      update: change((id: number, o: { title: string }) => Object.assign(groups.get(id)!, o)),
    },
    windows: {
      getAll: async () =>
        [...new Set([...tabs.values()].map((t) => t.windowId))].map((id) => ({
          id,
          type: "normal",
          tabs: [...tabs.values()].filter((t) => t.windowId === id),
        })),
      getLastFocused: async () => ({ id: Math.min(...[...tabs.values()].map((t) => t.windowId)) }),
      update: async () => undefined,
    },
  };
}

const cdp = {
  pin: () => undefined,
  unpin: () => undefined,
  detach: async () => undefined,
  ensure: async () => true,
  sweep: async () => undefined,
  forget: () => undefined,
};
const makeWorkspace = () =>
  new Workspace(
    { get: async () => undefined, set: async () => undefined, remove: async () => undefined },
    cdp as never,
  );

const vixiTabs = () =>
  [...tabs.values()].filter((t) => groups.get(t.groupId)?.title === TITLE).map((t) => t.id);

describe("while the user drags a tab", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    dragging = false;
    groups = new Map();
    tabs = new Map([
      [1, { id: 1, windowId: 1, index: 0, active: true, groupId: -1 } as chrome.tabs.Tab],
      [2, { id: 2, windowId: 2, index: 0, active: true, groupId: -1 } as chrome.tabs.Tab],
    ]);
    vi.stubGlobal("chrome", fakeChrome());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("opens the tab once they let go, in a window that is still there", async () => {
    dragging = true;
    const opened = makeWorkspace().openTab("https://a.example/");
    await vi.advanceTimersByTimeAsync(1500);
    expect(tabs.size).toBe(2);
    tabs.get(1)!.windowId = 2; // the last tab of window 1 went into window 2
    dragging = false;
    await vi.advanceTimersByTimeAsync(200);
    const { id, windowId } = await opened;
    expect(windowId).toBe(2);
    expect(vixiTabs()).toEqual([id]);
    expect(tabs.size).toBe(3);
  });

  it("opens nothing for a call that was cancelled meanwhile", async () => {
    dragging = true;
    const ac = new AbortController();
    const opened = makeWorkspace().openTab("https://a.example/", { signal: ac.signal });
    const failed = expect(opened).rejects.toThrow("cancelled");
    await vi.advanceTimersByTimeAsync(300);
    ac.abort(new Error("cancelled"));
    await failed;
    dragging = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(tabs.size).toBe(2);
  });

  it("closes the tab once they let go, and says why when they do not", async () => {
    const d = { workspace: makeWorkspace(), cdp } as unknown as ToolDeps;
    dragging = true;
    const closed = closeTab(d, 1);
    await vi.advanceTimersByTimeAsync(500);
    dragging = false;
    await vi.advanceTimersByTimeAsync(200);
    await closed;
    expect(tabs.has(1)).toBe(false);

    dragging = true;
    const refused = expect(closeTab(d, 2)).rejects.toMatchObject({ code: "tabs_locked" });
    await vi.advanceTimersByTimeAsync(11_000);
    await refused;
    expect(tabs.has(2)).toBe(true);
  });

  it("groups a tab on the next call when the drag outlasted the wait", async () => {
    const ws = makeWorkspace();
    dragging = true;
    const entered = ws.enter(1, { opened: await chrome.tabs.get(1) });
    await vi.advanceTimersByTimeAsync(11_000);
    await entered;
    dragging = false;
    expect(vixiTabs()).toEqual([]);
    await ws.enter(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(vixiTabs()).toEqual([1]);
  });

  it("takes an unused tab out of the group at the next sweep instead", async () => {
    const ws = makeWorkspace();
    await ws.enter(1, { opened: await chrome.tabs.get(1) });
    ws.leave(1);
    await vi.advanceTimersByTimeAsync(UNGROUP_MS);
    dragging = true;
    await ws.sweep(() => true);
    expect(vixiTabs()).toEqual([1]);
    dragging = false;
    await ws.sweep(() => true);
    expect(vixiTabs()).toEqual([]);
  });

  it.each([
    ["gives the user their tab back after it", false, 1],
    ["leaves them on the tab they chose meanwhile", true, 4],
  ])("a page opens a tab: %s", async (_name, movedOn, shown) => {
    const ws = makeWorkspace();
    await ws.enter(1, { opened: await chrome.tabs.get(1) });
    ws.link(1, new AbortController().signal);
    ws.onTabActivated(1, 1);
    const at = { windowId: 1, index: 1, groupId: -1, url: "https://b.example/" };
    tabs.set(4, { ...at, id: 4, active: false } as chrome.tabs.Tab);
    tabs.set(3, { ...at, id: 3, active: true, openerTabId: 1 } as chrome.tabs.Tab);
    tabs.get(1)!.active = false;
    dragging = true;
    void ws.onTabCreated({ ...tabs.get(3)! });
    await vi.advanceTimersByTimeAsync(300);
    if (movedOn) {
      tabs.get(3)!.active = false;
      tabs.get(4)!.active = true;
    }
    dragging = false;
    await vi.advanceTimersByTimeAsync(300);
    expect([...tabs.values()].filter((t) => t.active && t.windowId === 1).map((t) => t.id)).toEqual(
      [shown],
    );
  });
});
