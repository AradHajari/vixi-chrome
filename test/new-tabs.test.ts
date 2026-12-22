import { afterEach, describe, expect, it, vi } from "vitest";
import { watchNewTabs } from "../src/background/tools/common";

// Window 1: the user's selected tab 10 and Vixi's background tab 20.
function setup() {
  let created: ((t: chrome.tabs.Tab) => void) | null = null;
  let activated: ((a: { tabId: number; windowId: number }) => void) | null = null;
  const cdp: Array<(tabId: number, method: string, p: Record<string, unknown>) => void> = [];
  const update = vi.fn(async () => ({}));
  const tabs = new Map<number, chrome.tabs.Tab>([
    [10, { id: 10, windowId: 1, active: true } as chrome.tabs.Tab],
    [20, { id: 20, windowId: 1, active: false } as chrome.tabs.Tab],
  ]);
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => tabs.get(id) ?? Promise.reject(new Error("no tab")),
      query: async ({ windowId }: { windowId: number }) =>
        [...tabs.values()].filter((t) => t.active && t.windowId === windowId),
      update,
      onCreated: {
        addListener: (f: typeof created) => (created = f),
        removeListener: () => (created = null),
      },
      onActivated: {
        addListener: (f: typeof activated) => (activated = f),
        removeListener: () => (activated = null),
      },
    },
  });
  const adopted: number[] = [];
  const d = {
    cdp: {
      listen: (f: (typeof cdp)[number]) => {
        cdp.push(f);
        return () => cdp.splice(cdp.indexOf(f), 1);
      },
    },
    agentTabs: { add: async (id: number) => void adopted.push(id) },
    session: { enter: async () => undefined },
  } as never;
  const open = (id: number, openerTabId: number) => {
    const t = {
      id,
      windowId: 1,
      active: true,
      openerTabId,
      url: "https://example.com/",
    } as chrome.tabs.Tab;
    for (const o of tabs.values()) o.active = false; // Chrome selects a tab a link opens
    tabs.set(id, { ...t }); // onCreated gets a snapshot, not the live tab
    created?.(t);
    activated?.({ tabId: id, windowId: 1 });
  };
  const select = (id: number) => {
    for (const o of tabs.values()) o.active = o.id === id;
    activated?.({ tabId: id, windowId: 1 });
  };
  const windowOpen = () => cdp.forEach((f) => f(20, "Page.windowOpen", {}));
  return { d, open, windowOpen, select, adopted, update };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("tabs opened while Vixi clicks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves alone a tab the user opens from their own tab at the same moment", async () => {
    const { d, open, adopted, update } = setup();
    const watch = watchNewTabs(d, 20);
    await tick();
    open(30, 10);
    expect(await watch.collect(0)).toEqual([]);
    expect(adopted).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });

  it("adopts the popup Vixi's background tab opened, which Chrome credits to the selected tab", async () => {
    const { d, open, windowOpen, adopted, update } = setup();
    const watch = watchNewTabs(d, 20);
    await tick();
    windowOpen();
    open(30, 10);
    open(31, 10); // the user's own, at the same moment: one window.open, one tab
    expect((await watch.collect(0)).map((t) => t.tab)).toEqual(["30"]);
    expect(adopted).toEqual([30]);
    expect(update).toHaveBeenCalledWith(10, { active: true });
  });

  it("adopts a tab whose opener is Vixi's own tab", async () => {
    const { d, open, adopted } = setup();
    const watch = watchNewTabs(d, 20);
    open(30, 20);
    await watch.collect(0);
    expect(adopted).toEqual([30]);
  });

  it("counts a window open that Chrome credited to Vixi's tab, so it cannot adopt the user's tab too", async () => {
    const { d, open, windowOpen, adopted } = setup();
    const watch = watchNewTabs(d, 20);
    await tick();
    windowOpen();
    open(30, 20); // Vixi's popup, credited to Vixi's tab
    open(31, 10); // the user's own, at the same moment
    expect((await watch.collect(0)).map((t) => t.tab)).toEqual(["30"]);
    expect(adopted).toEqual([30]);
  });

  it("knows the user's selected tab once ready, so a popup that takes the selection gives it back", async () => {
    const { d, open, update } = setup();
    const watch = watchNewTabs(d, 20);
    await watch.ready; // the click and press tools wait for this before they act
    open(30, 20);
    await watch.collect(0);
    await tick();
    expect(update).toHaveBeenCalledWith(10, { active: true });
  });

  it("gives the user's tab back as soon as the window open is known, when the tab came first", async () => {
    const { d, open, windowOpen, update } = setup();
    const watch = watchNewTabs(d, 20);
    await watch.ready;
    open(30, 10);
    windowOpen();
    await tick();
    expect(update).toHaveBeenCalledWith(10, { active: true });
    await watch.collect(0);
  });

  it("a tab the user selected meanwhile is the one they get back", async () => {
    const { d, open, select, update } = setup();
    const watch = watchNewTabs(d, 20);
    await watch.ready;
    select(40);
    open(30, 20);
    await watch.collect(0);
    await tick();
    expect(update).toHaveBeenCalledWith(40, { active: true });
    expect(update).not.toHaveBeenCalledWith(10, expect.anything());
  });

  it("after Stop, adopts nothing", async () => {
    const { d, open, adopted } = setup();
    const watch = watchNewTabs(d, 20);
    open(30, 20);
    const ac = new AbortController();
    ac.abort(new Error("stopped"));
    await expect(watch.collect(300, ac.signal)).rejects.toThrow("stopped");
    expect(adopted).toEqual([]);
  });
});
