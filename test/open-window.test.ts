import { afterEach, describe, expect, it, vi } from "vitest";
import { Workspace, agentTabCreateOptions, pickWorkspaceWindow } from "../src/background/workspace";

const win = (id: number, o: Partial<chrome.windows.Window> = {}) =>
  ({ id, type: "normal", incognito: false, ...o }) as chrome.windows.Window;

describe("workspace window choice", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("opens in the user's last focused normal window when starting fresh", () => {
    expect(pickWorkspaceWindow({ windows: [win(1), win(2)], lastFocusedId: 2 })?.id).toBe(2);
  });

  it("stays inside the window that already holds Vixi's workspace even when the user focuses another window", () => {
    expect(
      pickWorkspaceWindow({
        windows: [win(1), win(2)],
        lastFocusedId: 2,
        workspaceWindowIds: [1],
      })?.id,
    ).toBe(1);
  });

  it("stays inside the window of the user tab the agent is actively using (e.g. YouTube in window 1 while user focuses window 2)", () => {
    expect(
      pickWorkspaceWindow({
        windows: [win(1), win(2)],
        lastFocusedId: 2,
        anchorWindowId: 1,
      })?.id,
    ).toBe(1);
    expect(
      pickWorkspaceWindow({
        windows: [win(1), win(2)],
        lastFocusedId: 2,
        activeSessionWindowIds: [1],
      })?.id,
    ).toBe(1);
  });

  it("never picks an incognito or popup window, and falls back to any normal window", () => {
    const windows = [win(1, { incognito: true }), win(2, { type: "popup" }), win(3)];
    expect(pickWorkspaceWindow({ windows, lastFocusedId: 1 })?.id).toBe(3);
    expect(
      pickWorkspaceWindow({ windows, workspaceWindowIds: [1, 2], anchorWindowId: 2 })?.id,
    ).toBe(3);
  });

  it("asks for a new window only when no normal non-incognito window is open", () => {
    expect(
      pickWorkspaceWindow({ windows: [win(1, { incognito: true })], lastFocusedId: 1 }),
    ).toBeUndefined();
  });

  it("serializes parallel openTab calls when zero windows exist so only one window and one Vixi group are created", async () => {
    const windows: chrome.windows.Window[] = [];
    const tabs = new Map<number, chrome.tabs.Tab>();
    let nextTab = 10;
    let nextWin = 1;
    const createWindow = vi.fn(async ({ url }: { url: string }) => {
      const wid = nextWin++;
      const tid = nextTab++;
      const tab = {
        id: tid,
        windowId: wid,
        index: 0,
        active: false,
        groupId: -1,
        url,
      } as chrome.tabs.Tab;
      tabs.set(tid, tab);
      const w = { id: wid, type: "normal", incognito: false, tabs: [tab] } as chrome.windows.Window;
      windows.push(w);
      return w;
    });
    const createTab = vi.fn(async (opts: chrome.tabs.CreateProperties) => {
      const tid = nextTab++;
      const tab = {
        id: tid,
        windowId: opts.windowId!,
        index: opts.index ?? 1,
        active: !!opts.active,
        groupId: -1,
        url: opts.url,
      } as chrome.tabs.Tab;
      tabs.set(tid, tab);
      windows.find((w) => w.id === opts.windowId)!.tabs!.push(tab);
      return tab;
    });
    vi.stubGlobal("chrome", {
      windows: {
        getAll: async () => windows,
        getLastFocused: async () => windows[0] ?? null,
        create: createWindow,
      },
      tabs: {
        get: async (id: number) => tabs.get(id)!,
        create: createTab,
        sendMessage: async () => undefined,
      },
    });
    const store = new Map<string, unknown>();
    const kv = {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      set: async (k: string, v: unknown) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k),
    };
    const cdp = { pin: () => undefined, ensure: async () => true };
    const ws = new Workspace(kv as never, cdp as never);

    const [t1, t2] = await Promise.all([
      ws.openTab("https://a.example/"),
      ws.openTab("https://b.example/"),
    ]);
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(createTab).toHaveBeenCalledTimes(1);
    expect(t1.windowId).toBe(t2.windowId);
  });

  it("opens in the background by default and forwards optional insertion index", () => {
    expect(agentTabCreateOptions("https://example.com", 7, false)).toEqual({
      url: "https://example.com",
      windowId: 7,
      active: false,
    });
    expect(agentTabCreateOptions("https://example.com", 7, false, 3)).toEqual({
      url: "https://example.com",
      windowId: 7,
      active: false,
      index: 3,
    });
    expect(agentTabCreateOptions("https://example.com", 7, true).active).toBe(true);
  });
});
