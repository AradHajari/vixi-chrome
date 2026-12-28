// The live preview's eyes: which frames of a tab count, and when there is a picture with every pixel.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolContext } from "../src/background/dispatcher";
import type { ToolDeps } from "../src/background/tools/common";
import { lookTools, tabList } from "../src/background/tools/look";

type Look = {
  state: string;
  hash: string;
  sharp: boolean;
  mime?: string;
  data?: string;
  doing?: string;
};

/** A tab that Vixi has, in a browser that sends its frames as Chrome does: one at the start, then one for each change. */
function browser() {
  const tab = { id: 7, url: "https://shop.example/", width: 1200, incognito: false };
  const said: Array<[string, Record<string, unknown>]> = [];
  let page = "one";
  let state = "active";
  let isRunning = false;
  let isBare = false;
  let isStill = false;
  let dialog: object | undefined;
  let stopMs = 0;
  let shotMs = 0;
  let frames = 0;
  let emit: (id: number, method: string, params: Record<string, unknown>) => void = () => undefined;
  const frame = (data = page) =>
    emit(7, "Page.screencastFrame", { data, sessionId: ++frames, metadata: {} });
  const workspace = {
    load: async () => undefined,
    stateOf: () => state,
    isBare: () => isBare,
    doing: (): string | undefined => undefined,
    turns: 0,
  };
  const cdp = {
    hasLog: () => true,
    log: () => ({ dialog }),
    isAttached: () => true,
    listen: (listener: typeof emit) => void (emit = listener),
    onDetach: () => undefined,
    peek: async (_id: number, method: string, params: Record<string, unknown>) => {
      if (method !== "Page.screencastFrameAck") said.push([method.slice(5), params]);
      if (method === "Page.captureScreenshot") {
        const data = `every pixel of ${page}`;
        if (shotMs) await new Promise((resolve) => setTimeout(resolve, shotMs));
        return { data };
      }
      if (method === "Page.startScreencast") {
        isRunning = true;
        if (!isStill) setTimeout(frame, 10);
      }
      if (method === "Page.stopScreencast") {
        isRunning = false;
        if (stopMs) await new Promise((resolve) => setTimeout(resolve, stopMs));
      }
      return {};
    },
  };
  const get = vi.fn(async () => ({ ...tab }));
  vi.stubGlobal("chrome", { tabs: { get } });
  const look = lookTools({ cdp, workspace } as unknown as ToolDeps)["browser.look"]!;
  return {
    said,
    tab,
    get,
    workspace,
    set: (next: {
      isBare?: boolean;
      isStill?: boolean;
      dialog?: object | undefined;
      stopMs?: number;
      shotMs?: number;
    }) => {
      ({ isBare = isBare, isStill = isStill, stopMs = stopMs, shotMs = shotMs } = next);
      if ("dialog" in next) ({ dialog } = next);
    },
    frame,
    /** The same document at another address, which it has not drawn yet. */
    go: (next: string) => {
      page = next;
      emit(7, "Page.navigatedWithinDocument", { frameId: "main", url: "" });
    },
    navigated: () => emit(7, "Page.frameNavigated", { frame: { id: "main" } }),
    show: (next: string) => {
      page = next;
      if (isRunning) frame();
    },
    take: (next: string) => {
      state = next;
      workspace.turns++;
    },
    look: async (args: object = {}): Promise<Look> => {
      const { signal } = new AbortController();
      const asked = look({ tab: 7, ms: 1000, px: 1450, ...args }, { signal } as ToolContext);
      let isDone = false;
      void asked.finally(() => (isDone = true));
      while (!isDone) await vi.advanceTimersByTimeAsync(5);
      return (await asked) as Look;
    },
  };
}
const names = (said: Array<[string, unknown]>) => said.map(([method]) => method);

beforeEach(() => {
  vi.useFakeTimers();
  // The real one takes real time, in which the clock here goes on.
  const digest = async (_: string, data: Uint8Array) => createHash("sha1").update(data).digest();
  vi.stubGlobal("crypto", { subtle: { digest } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends each change once, as large as it can be seen, and every pixel when nothing moves", async () => {
  const { said, show, look } = browser();
  const first = await look();
  expect(first).toMatchObject({ state: "live", sharp: false, mime: "image/jpeg", data: "one" });
  const size = { maxWidth: 1450, maxHeight: 2560 };
  expect(said.at(-1)).toEqual(["startScreencast", { format: "jpeg", quality: 90, ...size }]);
  const second = look({ hash: first.hash });
  await vi.advanceTimersByTimeAsync(200);
  show("two");
  const { hash } = await second;
  expect(await second).toMatchObject({ sharp: false, data: "two" });
  const sharp = await look({ hash });
  expect(sharp).toMatchObject({ hash, sharp: true, mime: "image/png", data: "every pixel of two" });
  const { length } = said;
  expect(await look({ hash, sharp: true })).toEqual({ state: "live", hash, sharp: true });
  expect(said).toHaveLength(length);
});

it("says with every answer what the agent is doing, also when the tab looks the same", async () => {
  const { workspace, look } = browser();
  workspace.doing = () => "Clicking Tea";
  const { hash, doing } = await look();
  expect(doing).toBe("Clicking Tea");
  expect(await look({ hash, sharp: true })).toMatchObject({ doing: "Clicking Tea" });
  workspace.doing = () => undefined;
  expect((await look({ hash, sharp: true })).doing).toBeUndefined();
});

it("does not take a tab for closed while the user drags one, and Chrome does not say", async () => {
  const { get, look } = browser();
  get.mockRejectedValueOnce(new Error("Tabs cannot be queried right now (user may be dragging)."));
  expect(await look()).toEqual({ state: "busy" });
  get.mockRejectedValueOnce(new Error("No tab with id: 7."));
  expect(await look()).toEqual({ state: "gone", isClosed: true });
});

it("sends no more than 25 pictures a second, and always the newest", async () => {
  const { show, look } = browser();
  let { hash } = await look();
  let n = 0;
  const moving = setInterval(() => show(`frame ${++n}`), 10);
  const start = Date.now();
  for (let i = 0; i < 25; i++) {
    const next = await look({ hash });
    expect(Number(next.data!.split(" ")[1])).toBeGreaterThanOrEqual(n - 1);
    ({ hash } = next);
  }
  clearInterval(moving);
  expect(Date.now() - start).toBeGreaterThan(900);
  expect(Date.now() - start).toBeLessThan(1500);
});

it("uses no frame from before the user had the tab, or of the page before", async () => {
  const { said, tab, frame, navigated, take, show, look } = browser();
  const { hash } = await look();
  show("their diary");
  take("takeover");
  expect(await look({ hash })).toEqual({ state: "held" });
  expect(said.at(-1)![0]).toBe("stopScreencast");
  take("active");
  frame("their diary");
  show("two");
  expect(await look({ hash })).toMatchObject({ data: "two" });

  show("page before");
  navigated();
  tab.url = "https://shop.example/cart";
  frame("page before");
  show("cart");
  expect(await look({ hash })).toMatchObject({ data: "cart" });
  expect(names(said).filter((name) => name === "startScreencast")).toHaveLength(3);
});

it("sends no frame of a page that is loaded again, though it comes late", async () => {
  const { frame, navigated, show, look } = browser();
  const { hash } = await look();
  const next = look({ hash });
  await vi.advanceTimersByTimeAsync(100);
  navigated();
  frame("page before");
  await vi.advanceTimersByTimeAsync(5);
  show("loaded again");
  expect(await next).toMatchObject({ data: "loaded again" });
});

it("sends no frame from the moment in which Vixi's border is off the page", async () => {
  const { set, show, look } = browser();
  const { hash } = await look();
  set({ isBare: true });
  show("without a border");
  set({ isBare: false });
  const next = look({ hash });
  await vi.advanceTimersByTimeAsync(100);
  show("two");
  expect(await next).toMatchObject({ data: "two" });
});

it("looks again when the tab has changed at such a moment, and nothing moves after it", async () => {
  const { set, show, look } = browser();
  const { hash } = await look();
  set({ isBare: true });
  show("two");
  expect(await look({ hash, ms: 200 })).toEqual({ state: "busy" });
  set({ isBare: false });
  expect(await look({ hash })).toMatchObject({ state: "live", data: "every pixel of two" });
});

it("keeps no picture that it took itself if something has happened meanwhile", async () => {
  for (const isBare of [false, true]) {
    const { set, show, look } = browser();
    set({ isStill: true, shotMs: 100 });
    const next = look({ ms: 2000 });
    await vi.advanceTimersByTimeAsync(300);
    // The first is on its way.
    set({ isBare });
    show("two");
    set({ isBare: false });
    expect(await next).toMatchObject({ data: isBare ? "every pixel of two" : "two" });
  }
});

it("starts no frames that nobody would stop", async () => {
  const { said, set, look } = browser();
  set({ stopMs: 5000 });
  const late = look();
  await vi.advanceTimersByTimeAsync(6000);
  await late;
  await vi.advanceTimersByTimeAsync(20_000);
  const last = names(said);
  expect(last.lastIndexOf("stopScreencast")).toBeGreaterThan(last.lastIndexOf("startScreencast"));
});

it("stops the frames of a page that is over, though nobody looks again", async () => {
  const { said, navigated, look } = browser();
  await look();
  navigated();
  await vi.advanceTimersByTimeAsync(2100);
  expect(names(said).at(-1)).toBe("stopScreencast");
});

it("rests while a dialog is open", async () => {
  const { set, get, look } = browser();
  const { hash } = await look();
  set({ dialog: {} });
  get.mockClear();
  expect(await look({ hash })).toEqual({ state: "live", hash, sharp: false });
  expect(get.mock.calls.length).toBeLessThan(10);
});

it("lets Chrome send frames only while somebody looks", async () => {
  const { said, look } = browser();
  await look();
  await vi.advanceTimersByTimeAsync(1900);
  expect(names(said).at(-1)).toBe("startScreencast");
  await vi.advanceTimersByTimeAsync(200);
  expect(names(said).at(-1)).toBe("stopScreencast");
  await look({ px: 2400 });
  expect(said.at(-1)).toMatchObject(["startScreencast", { maxWidth: 2400 }]);
  await look({ px: 800 });
  expect(said.at(-1)).toMatchObject(["startScreencast", { maxWidth: 800 }]);
});

/** Pictures of `data` that are half as wide each time, and weigh a quarter. */
function shrinks() {
  const sizes: number[] = [];
  vi.stubGlobal("fetch", async (url: string) => ({ blob: async () => url.split(",")[1] }));
  const close = () => undefined;
  vi.stubGlobal("createImageBitmap", async (data: string) => ({ width: data.length, close }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      private size = 0;
      getContext = () => ({
        drawImage: ({ width }: { width: number }) => sizes.push((this.size = width / 4)),
      });
      convertToBlob = async () => new Blob(["x".repeat((this.size * 3) / 4)]);
    },
  );
  return sizes;
}

it("makes a picture that is too large to send smaller, without asking Chrome again", async () => {
  const { said, show, look } = browser();
  const sizes = shrinks();
  const { hash } = await look();
  show("x".repeat(16_000_000));
  const moving = await look({ hash });
  expect(sizes).toEqual([4_000_000, 1_000_000]);
  expect(moving).toMatchObject({ state: "live", sharp: false, mime: "image/jpeg" });
  expect(moving.data).toHaveLength(1_000_000);
  // Nor is there one with every pixel.
  const still = await look({ hash: moving.hash });
  expect(still).toMatchObject({ hash: moving.hash, sharp: true, mime: "image/jpeg" });
  expect(still.data!.length).toBeLessThan(3_000_000);
  expect(names(said).filter((name) => name === "startScreencast")).toHaveLength(1);
});

it("stops Chrome after a dialog that was open when nobody looked any more", async () => {
  const { said, set, look } = browser();
  await look();
  set({ dialog: {} });
  said.length = 0;
  await vi.advanceTimersByTimeAsync(5000);
  expect(names(said)).toEqual([]);
  set({ dialog: undefined });
  await vi.advanceTimersByTimeAsync(2500);
  expect(names(said)).toEqual(["stopScreencast"]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(names(said)).toEqual(["stopScreencast"]);
});

it("takes no screenshot while Vixi's border is off the page", async () => {
  const { said, set, look } = browser();
  set({ isStill: true, shotMs: 300 });
  const asked = look({ ms: 100 });
  await vi.advanceTimersByTimeAsync(50);
  // It is away when the screenshot is asked for, and back when that is there.
  set({ isBare: true });
  await vi.advanceTimersByTimeAsync(150);
  expect(names(said).at(-1)).toBe("captureScreenshot");
  set({ isBare: false });
  expect((await asked).state).toBe("busy");
  expect(await look()).toMatchObject({ state: "live", data: "every pixel of one" });
});

it("shows nothing of what the same page had at another address", async () => {
  const { show, go, look } = browser();
  const { hash } = await look();
  // It goes there and back between two looks.
  show("another screen");
  go("another screen");
  go("the first one again");
  expect((await look({ hash })).data).toBe("every pixel of the first one again");
});

it("lists the tabs as they are at one moment, also when one is closed meanwhile", async () => {
  const open = new Set([7, 8]);
  const tabs = () => [...open].map((id) => ({ id, title: `${id}`, url: "https://shop.example/" }));
  const get = async (id: number) => tabs().find((tab) => tab.id === id) ?? Promise.reject(id);
  vi.stubGlobal("chrome", {
    tabs: { query: async () => tabs(), get },
    windows: { getAll: async () => (open.delete(8), []) },
  });
  const workspace = {
    ownedIds: async () => new Set(open),
    stateOf: (id: number) => (open.has(id) ? "active" : null),
  };
  const about = { url: "https://shop.example/", active: false, agent: true, work: "on" };
  expect(await tabList({ workspace } as unknown as ToolDeps)).toEqual([
    { tabId: 7, title: "7", ...about },
  ]);
});
