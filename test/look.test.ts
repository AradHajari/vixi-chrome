// The live preview's eyes: which frames of a tab count, and when there is a picture with every pixel.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolContext } from "../src/background/dispatcher";
import type { ToolDeps } from "../src/background/tools/common";
import { lookTools } from "../src/background/tools/look";

type Look = { state: string; hash: string; sharp: boolean; mime?: string; data?: string };

/** A tab that Vixi has, in a browser that sends its frames as Chrome does: one at the start, then one for each change. */
function browser() {
  const tab = { id: 7, url: "https://shop.example/", width: 1200, incognito: false };
  const said: Array<[string, Record<string, unknown>]> = [];
  let page = "one";
  let state = "active";
  let isRunning = false;
  let frames = 0;
  let emit: (id: number, method: string, params: Record<string, unknown>) => void = () => undefined;
  const frame = (data = page) =>
    emit(7, "Page.screencastFrame", { data, sessionId: ++frames, metadata: {} });
  const workspace = {
    load: async () => undefined,
    stateOf: () => state,
    isBare: () => false,
    turns: 0,
  };
  const cdp = {
    hasLog: () => false,
    isAttached: () => true,
    listen: (listener: typeof emit) => void (emit = listener),
    onDetach: () => undefined,
    peek: async (_id: number, method: string, params: Record<string, unknown>) => {
      if (method !== "Page.screencastFrameAck") said.push([method.slice(5), params]);
      if (method === "Page.captureScreenshot") return { data: `every pixel of ${page}` };
      if (method === "Page.startScreencast") {
        isRunning = true;
        setTimeout(frame, 10);
      }
      if (method === "Page.stopScreencast") isRunning = false;
      return {};
    },
  };
  vi.stubGlobal("chrome", { tabs: { get: async () => ({ ...tab }) } });
  const look = lookTools({ cdp, workspace } as unknown as ToolDeps)["browser.look"]!;
  return {
    said,
    tab,
    frame,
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

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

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
  expect(said.at(-1)).toMatchObject(["startScreencast", { maxWidth: 2400 }]);
});

it("says that a tab has changed when its picture is too large to send", async () => {
  const { show, look } = browser();
  const { hash } = await look();
  show("x".repeat(3_100_000));
  const next = await look({ hash });
  expect(next).toMatchObject({ state: "live", sharp: false });
  expect(next.hash).not.toBe(hash);
  expect(next.data).toBeUndefined();
});
