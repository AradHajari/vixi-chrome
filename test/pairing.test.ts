import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPairingDraft,
  parsePairingInput,
  readPairingDraft,
  writePairingDraft,
} from "../src/shared/pairing";
import type { Status } from "../src/shared/types";
import { type SurfaceTab, createOfferSurface } from "../src/background/offer-surface";
import { memoryKV } from "../src/background/store";
import { Window } from "happy-dom";

describe("parsePairingInput", () => {
  it("parses a complete pairing URL", () => {
    expect(parsePairingInput("http://127.0.0.1:19990/pair?code=CG9Q-4NCZ")).toEqual({
      server: "http://127.0.0.1:19990",
      code: "CG9Q-4NCZ",
    });
  });
  it("parses a URL and separate code pasted together", () => {
    expect(parsePairingInput("https://vixi.test/pair http://ignored CG9Q-4NCZ")).toBeNull();
    expect(parsePairingInput("http://127.0.0.1:19990 CG9Q-4NCZ")).toEqual({
      server: "http://127.0.0.1:19990",
      code: "CG9Q-4NCZ",
    });
  });
  it("does not treat a plain code as a full link", () => {
    expect(parsePairingInput("CG9Q-4NCZ")).toEqual({ server: "", code: "CG9Q-4NCZ" });
    expect(parsePairingInput("nonsense")).toBeNull();
  });
});

describe("pairing draft persistence", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses session storage and clears both available stores", async () => {
    const session = new Map<string, unknown>();
    const local = new Map<string, unknown>();
    const area = (map: Map<string, unknown>) => ({
      get: vi.fn(async (key: string) => ({ [key]: map.get(key) })),
      set: vi.fn(async (value: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(value)) map.set(k, v);
      }),
      remove: vi.fn(async (key: string) => {
        map.delete(key);
      }),
    });
    const sessionArea = area(session);
    const localArea = area(local);
    vi.stubGlobal("chrome", { storage: { session: sessionArea, local: localArea } });
    await writePairingDraft({ serverUrl: "http://127.0.0.1:19990", code: "CG9Q-4NCZ" });
    expect(await readPairingDraft()).toEqual({
      serverUrl: "http://127.0.0.1:19990",
      code: "CG9Q-4NCZ",
    });
    await clearPairingDraft();
    expect(session.size).toBe(0);
    expect(local.size).toBe(0);
  });
});

describe("pair offer popup", () => {
  it("keeps manual entry collapsed behind its toggle", async () => {
    const window = new Window();
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", window.document);
    vi.stubGlobal("navigator", window.navigator);
    vi.stubGlobal("chrome", {
      runtime: { sendMessage: vi.fn(async () => ({})) },
      storage: {
        session: { get: vi.fn(async () => ({})), set: vi.fn(), remove: vi.fn() },
        local: { get: vi.fn(async () => ({})), set: vi.fn(), remove: vi.fn() },
      },
    });
    const root = window.document.createElement("section") as unknown as HTMLElement;
    const status: Status = {
      phase: "unpaired",
      paused: false,
      deviceId: null,
      deviceName: "Chrome",
      server: "",
      registered: false,
      offer: { server: "http://127.0.0.1:19990", code: "CG9Q-4NCZ" },
      activity: null,
      error: null,
      connectedSince: null,
      reason: null,
      lastTest: null,
    };
    const { renderStatus } = await import("../src/shared/ui");
    renderStatus(root, status);
    expect(root.querySelector("#offer")).not.toBeNull();
    expect(root.querySelector("#pair-form")).not.toBeNull();
    expect(root.querySelector("details")?.open).toBe(false);
    expect(root.querySelector("#pair-server")?.getAttribute("value")).toBe(
      "http://127.0.0.1:19990",
    );
    expect(root.querySelector("#pair-code")?.getAttribute("value")).toBe("CG9Q-4NCZ");
    window.happyDOM.abort();
    vi.unstubAllGlobals();
  });

  it("Disconnect asks for a second click, and tool activity does not rebuild it in between", async () => {
    const window = new Window();
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", window.document);
    vi.stubGlobal("navigator", window.navigator);
    const sendMessage = vi.fn(async (_m: unknown) => ({}));
    vi.stubGlobal("chrome", { runtime: { sendMessage } });
    const root = window.document.createElement("section") as unknown as HTMLElement;
    const status: Status = {
      phase: "online",
      paused: false,
      deviceId: "d",
      deviceName: "Chrome",
      server: "http://127.0.0.1:19989",
      registered: true,
      offer: null,
      activity: null,
      error: null,
      connectedSince: 1,
      reason: null,
      lastTest: null,
    };
    const { renderStatus } = await import("../src/shared/ui");
    renderStatus(root, status);
    const disc = root.querySelector<HTMLButtonElement>("#disconnect")!;
    disc.click();
    await Promise.resolve();
    expect(sendMessage).not.toHaveBeenCalled();
    renderStatus(root, { ...status, activity: { tool: "browser.click", tabTitle: "Inbox" } });
    expect(root.querySelector("#activity")?.textContent).toContain("Inbox");
    expect(root.querySelector("#disconnect")).toBe(disc);
    disc.click();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith({ type: "disconnect" });
    window.happyDOM.abort();
    vi.unstubAllGlobals();
  });
});

describe("offer surface", () => {
  const url = (p: string) => `chrome-extension://vixi/${p}`;
  const setup = (popupWorks: boolean, tabs: SurfaceTab[] = []) => {
    const kv = memoryKV();
    const calls = { popup: 0, windows: 0, focused: [] as number[], closed: [] as number[] };
    const surface = createOfferSurface({
      kv,
      url,
      openPopup: async () => {
        calls.popup++;
        if (!popupWorks) throw new Error("no active window");
      },
      queryTabs: async () => tabs,
      openWindow: async (u) => {
        calls.windows++;
        const tab = { id: 100 + calls.windows, windowId: 9, url: u };
        tabs.push(tab);
        return tab;
      },
      focus: async (t) => void calls.focused.push(t.id!),
      closeTab: async (id) => void calls.closed.push(id),
    });
    return { surface, calls, kv };
  };

  it("opens the toolbar popup once for a /pair page that keeps re-offering", async () => {
    const { surface, calls } = setup(true);
    await Promise.all([surface.show("s A"), surface.show("s A")]);
    await surface.show("s A");
    expect(calls).toMatchObject({ popup: 1, windows: 0 });
    await surface.show("s B");
    expect(calls.popup).toBe(2);
  });

  it("falls back to one popup window, reuses it, and closes it when the offer is gone", async () => {
    const { surface, calls, kv } = setup(false);
    await surface.show("s A");
    await surface.show("s B");
    expect(calls.windows).toBe(1);
    expect(calls.focused).toEqual([101]);
    await surface.done();
    expect(calls.closed).toEqual([101]);
    expect(kv.data).toEqual({});
    await surface.done();
    expect(calls.closed).toEqual([101]);
  });

  it("reuses a popup.html tab that is already open instead of opening another", async () => {
    const { surface, calls } = setup(false, [{ id: 7, windowId: 1, url: url("popup.html") }]);
    await surface.show("s A");
    expect(calls).toMatchObject({ windows: 0, focused: [7] });
    await surface.done();
    expect(calls.closed).toEqual([]);
  });
});
