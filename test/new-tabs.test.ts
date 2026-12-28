import { afterEach, describe, expect, it, vi } from "vitest";
import { Workspace } from "../src/background/workspace";

// Window 1: the user's selected tab 10 and Vixi's background tab 20.
function setup() {
  let created: ((t: chrome.tabs.Tab) => void) | null = null;
  let activated: ((a: { tabId: number; windowId: number }) => void) | null = null;
  const cdpListeners: Array<(tabId: number, method: string, p: Record<string, unknown>) => void> =
    [];
  const updateTab = vi.fn(async () => ({}));
  const updateWindow = vi.fn(async () => ({}));
  const tabs = new Map<number, chrome.tabs.Tab>([
    [10, { id: 10, windowId: 1, active: true } as chrome.tabs.Tab],
    [20, { id: 20, windowId: 1, active: false } as chrome.tabs.Tab],
  ]);
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => tabs.get(id) ?? Promise.reject(new Error("no tab")),
      query: async ({ windowId }: { windowId: number }) =>
        [...tabs.values()].filter((t) => t.active && t.windowId === windowId),
      update: updateTab,
      sendMessage: async () => undefined,
      onCreated: {
        addListener: (f: typeof created) => (created = f),
        removeListener: () => (created = null),
      },
      onActivated: {
        addListener: (f: typeof activated) => (activated = f),
        removeListener: () => (activated = null),
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      getLastFocused: async () => ({ id: 1 }),
      update: updateWindow,
    },
  });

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
    listen: (f: (typeof cdpListeners)[number]) => {
      cdpListeners.push(f);
      return () => cdpListeners.splice(cdpListeners.indexOf(f), 1);
    },
  };
  const ws = new Workspace(kv as never, cdp as never);

  const open = (
    id: number,
    openerTabId: number | undefined,
    opts: { windowId?: number; url?: string } = {},
  ) => {
    const windowId = opts.windowId ?? 1;
    const t = {
      id,
      windowId,
      active: true,
      openerTabId,
      url: opts.url ?? "https://example.com/",
    } as chrome.tabs.Tab;
    for (const o of tabs.values()) if (o.windowId === windowId) o.active = false;
    tabs.set(id, { ...t });
    created?.(t);
    activated?.({ tabId: id, windowId });
  };
  const select = (id: number) => {
    for (const o of tabs.values()) if (o.windowId === 1) o.active = o.id === id;
    activated?.({ tabId: id, windowId: 1 });
  };
  const windowOpen = (url = "https://example.com/") =>
    cdpListeners.forEach((f) => f(20, "Page.windowOpen", { url }));
  return { ws, open, windowOpen, select, updateTab, updateWindow };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("tabs opened while Vixi clicks", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves alone a tab the user opens from their own tab at the same moment", async () => {
    const { ws, open, updateTab } = setup();
    const watch = ws.watchPopups(20);
    await watch.ready;
    open(30, 10);
    expect(await watch.collect(0)).toEqual([]);
    expect(ws.get(30)?.owned).toBeFalsy();
    expect(updateTab).not.toHaveBeenCalled();
  });

  it("adopts the popup Vixi's background tab opened (credited by Chrome to the user's active tab) and restores the user's tab", async () => {
    const { ws, open, windowOpen, updateTab } = setup();
    const watch = ws.watchPopups(20);
    await watch.ready;
    windowOpen("https://popup.example/");
    open(30, 10, { url: "https://popup.example/" });
    open(31, 10, { url: "https://user.example/" }); // the user's own, at the same moment: one window.open, one tab
    expect((await watch.collect(0)).map((t) => t.tab)).toEqual(["30"]);
    expect(ws.get(30)?.owned).toBe(true);
    expect(ws.get(31)?.owned).toBeFalsy();
    expect(updateTab).toHaveBeenCalledWith(10, { active: true });
  });

  it("adopts a tab whose opener is Vixi's own tab", async () => {
    const { ws, open } = setup();
    const watch = ws.watchPopups(20);
    open(30, 20);
    await watch.collect(0);
    expect(ws.get(30)?.owned).toBe(true);
  });

  it("counts a window open credited to Vixi's tab in either arrival order so it cannot adopt the user's tab too", async () => {
    const { ws, open, windowOpen } = setup();
    const watch = ws.watchPopups(20);
    await watch.ready;
    open(30, 20); // arrives before Page.windowOpen
    windowOpen();
    open(31, 10); // the user's own, at the same moment
    expect((await watch.collect(0)).map((t) => t.tab)).toEqual(["30"]);
    expect(ws.get(30)?.owned).toBe(true);
    expect(ws.get(31)?.owned).toBeFalsy();
  });

  it("restores focus to the user's window when a popup opens in a separate popup window", async () => {
    const { ws, open, windowOpen, updateWindow } = setup();
    const watch = ws.watchPopups(20);
    await watch.ready;
    windowOpen("https://oauth.example/");
    open(35, undefined, { windowId: 2, url: "https://oauth.example/" });
    await tick();
    expect(updateWindow).toHaveBeenCalledWith(1, { focused: true });
    expect((await watch.collect(0)).map((t) => t.tab)).toEqual(["35"]);
  });

  it("gives the user's tab back as soon as Page.windowOpen arrives when the tab came first", async () => {
    const { ws, open, windowOpen, updateTab } = setup();
    const watch = ws.watchPopups(20);
    await watch.ready;
    open(30, 10);
    windowOpen();
    await tick();
    expect(updateTab).toHaveBeenCalledWith(10, { active: true });
    await watch.collect(0);
  });

  it("respects a tab the user selected meanwhile and never snaps them back to the older one", async () => {
    const { ws, open, select, updateTab } = setup();
    const watch = ws.watchPopups(20);
    await watch.ready;
    select(40);
    open(30, 20);
    await watch.collect(0);
    await tick();
    expect(updateTab).toHaveBeenCalledWith(40, { active: true });
    expect(updateTab).not.toHaveBeenCalledWith(10, expect.anything());
  });

  it("after Stop, adopts nothing", async () => {
    const { ws, open } = setup();
    const watch = ws.watchPopups(20);
    open(30, 20);
    const ac = new AbortController();
    ac.abort(new Error("stopped"));
    await expect(watch.collect(300, ac.signal)).rejects.toThrow("stopped");
    expect(ws.get(30)?.owned).toBeFalsy();
  });

  it("passive onTabCreated restores user active tab only while Vixi is actively busy on the opener, never when idle or in takeover", async () => {
    const { ws, updateTab } = setup();
    await ws.enter(20, { opened: await chrome.tabs.get(20) });
    ws.onTabActivated(10, 1);

    // Not busy (user clicked a link in tab 20 themselves): leave it completely alone.
    await ws.onTabCreated({
      id: 41,
      windowId: 1,
      active: true,
      openerTabId: 20,
      url: "https://user-clicked.example/",
    } as chrome.tabs.Tab);
    expect(updateTab).not.toHaveBeenCalled();
    expect(ws.get(41)?.owned).toBeFalsy();

    // Actively busy (Vixi is running a tool on tab 20): restore user's tab 10 immediately.
    const link = ws.link(20, new AbortController().signal);
    try {
      await ws.onTabCreated({
        id: 20,
        windowId: 1,
        active: true,
        openerTabId: 20,
        url: "https://example.com/",
      } as chrome.tabs.Tab);
      expect(updateTab).toHaveBeenCalledWith(10, { active: true });
    } finally {
      link.done();
    }
  });
});
