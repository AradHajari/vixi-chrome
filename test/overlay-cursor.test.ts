// @vitest-environment happy-dom
// The AI cursor layer of the in-page overlay (src/page/overlay.ts): messages in, DOM state and the glide time out.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (m: unknown, sender: unknown, respond: (r: unknown) => void) => boolean;
let listener: Listener;
let shadow: ShadowRoot;
let builtOnLoad = false;

beforeAll(async () => {
  // The overlay's shadow root is closed on purpose; the test reads it through attachShadow.
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init: ShadowRootInit) {
    shadow = attach.call(this, { ...init, mode: "open" });
    return shadow;
  };
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      id: "vixi",
      onMessage: {
        addListener: (l: Listener) => {
          listener = l;
        },
      },
      sendMessage: () => Promise.resolve(null),
    },
    i18n: { getUILanguage: () => "en-US" },
  };
  Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 700, configurable: true });
  await import("../src/page/overlay");
  builtOnLoad = shadow !== undefined;
});

const send = (m: Record<string, unknown>) => {
  let out: { ok?: boolean; ms?: number } = {};
  listener({ type: "vixi:overlay", ...m }, {}, (r) => {
    out = r as typeof out;
  });
  return out;
};
const cur = () => shadow.querySelector(".cur") as HTMLElement;
const text = () => shadow.querySelector(".cur-text")!.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  send({ op: "remove" });
  send({ op: "set", state: "active" });
});
afterEach(() => vi.useRealTimers());

describe("overlay cursor", () => {
  it("builds nothing in a page until there is something to show", () => {
    expect(builtOnLoad).toBe(false);
  });

  it("is pointer-events:none, lives in the shadow root, and starts hidden", () => {
    expect(cur()).toBeTruthy();
    expect(cur().classList.contains("on")).toBe(false);
    expect(
      shadow.adoptedStyleSheets.length + shadow.querySelectorAll("style").length,
    ).toBeGreaterThan(0);
    const css =
      shadow.adoptedStyleSheets
        .map((s) =>
          Array.from(s.cssRules)
            .map((r) => r.cssText)
            .join("\n"),
        )
        .join("\n") + [...shadow.querySelectorAll("style")].map((s) => s.textContent).join("\n");
    expect(css).toMatch(/\.cur \{[^}]*pointer-events: none/);
    expect(css).toMatch(/\.cur \{[^}]*z-index: 2147483647/);
  });

  const at = (x: number, y: number) => `translate3d(${x}px, ${y}px, 0)`;
  const said = () => cur().classList.contains("said");

  it("goes to what an action is for, says what it does there, and answers how long the glide takes", () => {
    send({ op: "cursor", x: 200, y: 150, action: "type", labelKey: "type", labelArg: "Email" });
    expect(cur().style.transform).toBe(at(200, 150));
    expect(cur().getAttribute("data-action")).toBe("type");
    expect(text()).toBe("Typing in Email");
    const click = send({
      op: "cursor",
      x: 300,
      y: 400,
      action: "click",
      labelKey: "click",
      labelArg: "Sign in",
    });
    expect(cur().style.transform).toBe(at(300, 400));
    expect(text()).toBe("Clicking Sign in");
    expect(click.ms).toBeGreaterThanOrEqual(260);
    expect(click.ms).toBeLessThanOrEqual(450);
    expect(cur().classList.contains("click")).toBe(false);
    vi.advanceTimersByTime(click.ms!);
    expect(cur().classList.contains("click")).toBe(true); // the ripple comes as the glide ends
    send({ op: "cursor", x: 240, y: 180, action: "scroll", labelKey: "scrollUp", dir: "up" });
    vi.advanceTimersByTime(150);
    expect(cur().getAttribute("data-dir")).toBe("up");
    expect(text()).toBe("Scrolling up");
  });

  it("costs nothing to stay put, but gives each of two clicks on one button its moment", () => {
    send({ op: "cursor", x: 300, y: 200, action: "hover", labelKey: "hoverAny" });
    const again = { op: "cursor", x: 300, y: 200 };
    expect(send({ ...again, action: "hover", labelKey: "hoverAny" }).ms).toBe(0);
    expect(send({ ...again, action: "click", labelKey: "clickAny" }).ms).toBe(80);
  });

  it("stays on what it acted on: only the words go", () => {
    const r = send({ op: "cursor", x: 300, y: 200, action: "click", labelKey: "clickAny" });
    vi.advanceTimersByTime(r.ms! + 1500);
    expect(said()).toBe(false);
    vi.advanceTimersByTime(200);
    expect(said()).toBe(true);
    expect(cur().getAttribute("data-action")).toBe("move"); // nothing goes on moving in it
    vi.advanceTimersByTime(60_000);
    expect(cur().classList.contains("on")).toBe(true);
    expect(cur().style.transform).toBe(at(300, 200));
  });

  it("is not moved by a step that points nowhere", () => {
    send({ op: "cursor", x: 300, y: 200, action: "click", labelKey: "clickAny" });
    send({ op: "status", labelKey: "waiting" });
    send({ op: "cursor", action: "scroll", labelKey: "scrollDown", dir: "down" });
    vi.advanceTimersByTime(500);
    expect(cur().style.transform).toBe(at(300, 200));
    expect(text()).toBe("Scrolling down");
  });

  it("is seen on what it clicked before it leaves for the next thing", () => {
    const first = send({ op: "cursor", x: 310, y: 200, action: "click", labelKey: "clickAny" });
    vi.advanceTimersByTime(first.ms!);
    const next = send({
      op: "cursor",
      x: 600,
      y: 500,
      action: "click",
      labelKey: "clickAny",
      brief: true,
    });
    expect(cur().style.transform).toBe(at(310, 200));
    expect(next.ms).toBe(150 + 160); // the caller waits for both
    vi.advanceTimersByTime(150);
    expect(cur().style.transform).toBe(at(600, 500));
  });

  it("a double click ripples twice, a right click marks its ripple", () => {
    const r = send({
      op: "cursor",
      x: 300,
      y: 200,
      action: "dblclick",
      labelKey: "dblclick",
      labelArg: "Row",
    });
    expect(text()).toBe("Double-clicking Row");
    vi.advanceTimersByTime(r.ms! + 5);
    expect(cur().classList.contains("click")).toBe(true);
    cur().classList.remove("click");
    vi.advanceTimersByTime(175);
    expect(cur().classList.contains("click")).toBe(true); // the second ripple
    vi.advanceTimersByTime(150);
    const r2 = send({
      op: "cursor",
      x: 400,
      y: 250,
      action: "rightclick",
      labelKey: "rightclick",
      labelArg: "File",
    });
    expect(text()).toBe("Right-clicking File");
    expect(cur().getAttribute("data-btn")).toBe("right");
    vi.advanceTimersByTime(r2.ms! + 5);
    expect(cur().classList.contains("click")).toBe(true);
  });

  it("flips the label to the left near the right edge and above near the bottom", () => {
    send({ op: "cursor", x: 100, y: 100, action: "move", labelKey: "clickAny" });
    expect(cur().getAttribute("data-h")).toBe("right");
    expect(cur().getAttribute("data-v")).toBe("down");
    // happy-dom has no layout: give the pill a width and height so the edge test has something to measure
    const tag = shadow.querySelector(".cur-tag") as HTMLElement;
    Object.defineProperty(tag, "offsetWidth", { value: 120, configurable: true });
    Object.defineProperty(tag, "offsetHeight", { value: 22, configurable: true });
    send({ op: "cursor", x: 980, y: 690, action: "move", labelKey: "clickAny" });
    expect(cur().getAttribute("data-h")).toBe("left");
    expect(cur().getAttribute("data-v")).toBe("up");
  });

  it("goes away on take over, and for a screenshot (hide / show)", () => {
    send({ op: "cursor", x: 300, y: 300, action: "move", labelKey: "clickAny" });
    send({ op: "set", state: "takeover" });
    expect(cur().classList.contains("on")).toBe(false);
    expect(send({ op: "cursor", x: 1, y: 1, action: "move", labelKey: "clickAny" }).ms).toBe(0); // not while the user drives
    expect(cur().classList.contains("on")).toBe(false);
    send({ op: "set", state: "active" });
    send({ op: "cursor", x: 300, y: 300, action: "move", labelKey: "clickAny" });
    send({ op: "set", state: "idle" }); // Vixi is waiting for its next task: its cursor is not left lying on the page
    expect(cur().classList.contains("on")).toBe(false);
    send({ op: "set", state: "active" });
    send({ op: "cursor", x: 300, y: 300, action: "move", labelKey: "clickAny" });
    // Hidden for a screenshot without tearing its layers down (display: none made heavy pages repaint and flash).
    const host = document.querySelector("[data-vixi-overlay]") as HTMLElement;
    send({ op: "hide" });
    expect(host.style.visibility).toBe("hidden");
    expect(cur().classList.contains("on")).toBe(true);
    send({ op: "show" });
    expect(host.style.visibility).toBe("visible");
    send({ op: "hide" });
    vi.advanceTimersByTime(10_000); // whoever hid it is gone: Stop comes back
    expect(host.style.visibility).toBe("visible");
    send({ op: "hide" });
    send({ op: "remove" }); // the tab was let go in the middle of a picture
    send({ op: "set", state: "active" });
    expect(host.style.visibility).toBe("visible");
  });

  it("makes way for a screenshot with the red edge left on, and comes back even if nobody says the picture was taken", async () => {
    const still = async (watched: boolean) => {
      let out: unknown;
      const later = listener({ type: "vixi:overlay", op: "still", watched }, {}, (r) => (out = r));
      expect(later).toBe(true); // Chrome keeps the channel open for an answer that takes a moment
      await vi.advanceTimersByTimeAsync(200);
      return out as { edge: unknown };
    };
    const away = () =>
      [".frame", ".dock", ".cur"].map((s) => shadow.querySelector(s)!.getAttribute("data-still"));
    const host = document.querySelector("[data-vixi-overlay]") as HTMLElement;
    send({ op: "cursor", x: 300, y: 300, action: "move", labelKey: "clickAny" });

    expect(await still(true)).toEqual({ ok: true, edge: { width: 0, height: 0 } }); // happy-dom has no layout
    expect(away()).toEqual(["", "", ""]);
    expect(host.style.visibility).not.toBe("hidden");
    send({ op: "show" });
    expect(away()).toEqual([null, null, null]);

    await still(false);
    expect(away()).toEqual(["now", "now", "now"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(away()).toEqual([null, null, null]);

    send({ op: "set", state: "takeover" });
    expect((await still(true)).edge).toBeNull(); // no edge on the screen: nothing to take out
  });

  it("live: follows a stroke point by point at an even pace, and stays where it ends", () => {
    send({ op: "cursor", x: 100, y: 100, action: "drag", labelKey: "dragAny" });
    vi.advanceTimersByTime(500);
    for (let i = 1; i <= 20; i++) {
      const [x, y] = [100 + i * 10, 100 + i * 5];
      const r = send({ op: "cursor", x, y, action: "drag", labelKey: "dragAny", live: true });
      expect(r.ms).toBe(0);
      expect(cur().style.transform).toBe(at(x, y));
      expect(cur().classList.contains("live")).toBe(true);
      vi.advanceTimersByTime(40);
    }
    vi.advanceTimersByTime(2000);
    expect(cur().style.transform).toBe(at(300, 200));
    expect(cur().classList.contains("live")).toBe(false);
  });

  it("live: a pointer that was not showing appears at the point", () => {
    send({ op: "cursor", x: 300, y: 200, action: "drag", labelKey: "dragAny", live: true });
    expect(cur().style.transform).toBe(at(300, 200));
    expect(cur().style.getPropertyValue("--dur")).toBe("0ms");
  });

  it("the page's own CSS cannot hide the control bar: its lock is inline and !important", () => {
    send({ op: "set", state: "active" });
    const host = document.querySelector("[data-vixi-overlay]") as HTMLElement;
    expect(host.style.getPropertyPriority("all")).toBe("important");
    expect(host.style.getPropertyPriority("visibility")).toBe("important");
  });

  it("clamps the point into the viewport", async () => {
    send({ op: "cursor", x: -50, y: 5000, action: "move", labelKey: "clickAny" });
    expect(cur().style.transform).toBe("translate3d(0px, 698px, 0)");
  });
});

it("a brief glide is quick however far it goes, and says how long it takes", () => {
  send({ op: "cursor", x: 10, y: 10, action: "click", labelKey: "clickAny" });
  const far = send({ op: "cursor", x: 900, y: 600, action: "click", labelKey: "clickAny" });
  const brief = send({
    op: "cursor",
    x: 10,
    y: 10,
    action: "click",
    labelKey: "clickAny",
    brief: true,
  });
  expect(far.ms).toBeGreaterThan(400);
  expect(brief.ms).toBe(160);
  expect(cur().style.transform).toBe("translate3d(10px, 10px, 0)");
});

describe("the bar's line about a step that points nowhere", () => {
  const doing = () => shadow.querySelector(".doing")!.textContent;

  it("says what the step does while it runs, without a flicker between two steps", () => {
    send({ op: "status", labelKey: "reading" });
    expect(doing()).toBe("Reading the page");
    send({ op: "status" });
    vi.advanceTimersByTime(300);
    expect(doing()).toBe("Reading the page");
    send({ op: "status", labelKey: "viewing" });
    expect(doing()).toBe("Viewing the page");
    vi.advanceTimersByTime(1000);
    expect(doing()).toBe("Viewing the page"); // the end of the step before does not take it down
    send({ op: "status" });
    vi.advanceTimersByTime(600);
    expect(doing()).toBe("");
  });

  it("says that a long step is still working, except when Vixi waits on purpose", () => {
    for (const [labelKey, after] of [
      ["reading", "Still working…"],
      ["waiting", "Waiting for the page"],
    ]) {
      send({ op: "status", labelKey });
      vi.advanceTimersByTime(3000);
      send({ op: "status", labelKey }); // repeated while the step lasts: the same step, the same clock
      vi.advanceTimersByTime(1500);
      expect(doing()).toBe(after);
    }
  });

  it("goes by itself when the extension no longer says that the step lasts, and when Vixi is done", () => {
    send({ op: "status", labelKey: "waiting" });
    vi.advanceTimersByTime(9_900);
    expect(doing()).toBe("Waiting for the page");
    vi.advanceTimersByTime(200);
    expect(doing()).toBe("");
    send({ op: "status", labelKey: "waiting" });
    send({ op: "set", state: "idle" });
    expect(doing()).toBe("");
    send({ op: "status", labelKey: "waiting" }); // late: the user has the tab
    expect(doing()).toBe("");
  });

  it("opens a bar that had shrunk to the logo", () => {
    const compact = () => shadow.querySelector(".dock")!.classList.contains("compact");
    vi.advanceTimersByTime(9_100);
    expect(compact()).toBe(true);
    send({ op: "status", labelKey: "reading" });
    expect(compact()).toBe(false);
  });
});

describe("the bar while Vixi sends real input", () => {
  const locked = () => shadow.querySelector(".dock")!.classList.contains("locked");
  const box = (left: number, top: number, right: number, bottom: number) => ({
    left,
    top,
    right,
    bottom,
  });

  it("lets clicks through to the page under it, and keeps Stop usable when the input goes elsewhere", () => {
    send({ op: "interactive", interactive: false }); // a click whose place is not known yet
    expect(locked()).toBe(true);
    send({ op: "interactive", interactive: true });
    expect(locked()).toBe(false);
    // In a 1000 x 700 page the bar is at the bottom, in the middle.
    send({ op: "interactive", interactive: false, areas: [box(100, 100, 900, 500)] });
    expect(locked()).toBe(false);
    send({ op: "interactive", interactive: false, areas: [box(0, 660, 60, 700)] });
    expect(locked()).toBe(false);
    send({
      op: "interactive",
      interactive: false,
      areas: [box(0, 0, 9, 9), box(400, 300, 450, 680)],
    });
    expect(locked()).toBe(true);
  });
});

describe("a cursor on a page that has just loaded", () => {
  const glidesFrom = async (m: Record<string, unknown>) => {
    delete (globalThis as { __vixiOverlay?: unknown }).__vixiOverlay;
    vi.resetModules();
    await import("../src/page/overlay");
    send({ op: "set", state: "active" });
    const starts: string[] = [];
    const set = CSSStyleDeclaration.prototype.setProperty;
    const spy = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty").mockImplementation(function (
      this: CSSStyleDeclaration,
      name,
      value,
      priority,
    ) {
      if (name === "--dur" && value !== "0ms") starts.push(cur().style.transform);
      set.call(this, name, value, priority);
    });
    send({ op: "cursor", action: "click", labelKey: "clickAny", ...m });
    spy.mockRestore();
    send({ op: "remove" });
    return starts;
  };

  it("goes on from where it was, and comes from close by the first time", async () => {
    expect(await glidesFrom({ x: 500, y: 300, from: { x: 80, y: 90 } })).toEqual([
      "translate3d(80px, 90px, 0)",
    ]);
    expect(await glidesFrom({ x: 500, y: 300 })).toEqual(["translate3d(560px, 360px, 0)"]);
  });
});

describe("an indicator the extension can no longer clear", () => {
  const onPage = () => document.querySelector("[data-vixi-overlay]") !== null;
  const runtime = () =>
    (globalThis as unknown as { chrome: { runtime: { id?: string; sendMessage: unknown } } }).chrome
      .runtime;

  it("goes when the user returns to a page Vixi is done with, and stays on one it is using", async () => {
    const back = async () => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      await vi.advanceTimersByTimeAsync(0);
    };
    const original = runtime().sendMessage;
    try {
      runtime().sendMessage = () => Promise.resolve({ type: "vixi:overlay", op: "set" });
      await back();
      expect(onPage()).toBe(true);
      runtime().sendMessage = () => Promise.resolve(null);
      await back();
      expect(onPage()).toBe(false);
    } finally {
      runtime().sendMessage = original;
    }
  });

  it("goes when the extension is updated or reloaded", async () => {
    expect(onPage()).toBe(true);
    runtime().id = undefined;
    try {
      await vi.advanceTimersByTimeAsync(2001);
      expect(onPage()).toBe(false);
    } finally {
      runtime().id = "vixi";
    }
  });

  it("waits for documentElement instead of appending to document when injected before <html> exists", async () => {
    send({ op: "remove" });
    expect(onPage()).toBe(false);

    const html = document.documentElement;
    const docAppend = vi.spyOn(document, "append");
    let observerCb: (() => void) | undefined;
    const disconnect = vi.fn();
    const OrigMO = globalThis.MutationObserver;
    vi.stubGlobal(
      "MutationObserver",
      class {
        constructor(cb: () => void) {
          observerCb = cb;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    Object.defineProperty(document, "documentElement", {
      value: null,
      configurable: true,
    });
    try {
      send({ op: "set", state: "active" });
      expect(docAppend).not.toHaveBeenCalled();
      expect(observerCb).toBeDefined();

      // Unmounting before <html> appears cancels attachment.
      send({ op: "remove" });
      expect(disconnect).toHaveBeenCalled();

      // Remounting while null, then restoring <html>, attaches to documentElement.
      send({ op: "set", state: "active" });
      Object.defineProperty(document, "documentElement", {
        value: html,
        configurable: true,
      });
      observerCb!();
      expect(onPage()).toBe(true);
      expect(docAppend).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(document, "documentElement", {
        value: html,
        configurable: true,
      });
      vi.stubGlobal("MutationObserver", OrigMO);
      docAppend.mockRestore();
    }
  });
});
