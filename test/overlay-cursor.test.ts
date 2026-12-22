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

  const REST = "translate3d(958px, 658px, 0)"; // bottom-right: 24 px inset + the arrow's reach, in a 1000 x 700 viewport

  it("rests in the bottom-right corner with a status label when nothing points anywhere", () => {
    const a = send({ op: "cursor", action: "move", labelKey: "reading" });
    expect(a.ok).toBe(true);
    expect(cur().classList.contains("on")).toBe(true);
    expect(cur().hasAttribute("data-rest")).toBe(true);
    expect(cur().style.transform).toBe(REST);
    expect(text()).toBe("Reading the page");
    send({ op: "cursor", action: "move", labelKey: "viewing" });
    expect(text()).toBe("Viewing the page");
    send({ op: "cursor", action: "move", labelKey: "searching" });
    expect(text()).toBe("Searching the page");
    expect(cur().style.transform).toBe(REST);
  });

  it("typing and scrolling glide to the target when given coordinates, and rest in the corner without coordinates", () => {
    send({ op: "cursor", x: 200, y: 150, action: "type", labelKey: "type", labelArg: "Email" });
    expect(cur().style.transform).toBe("translate3d(200px, 150px, 0)");
    expect(cur().hasAttribute("data-rest")).toBe(false);
    expect(cur().getAttribute("data-action")).toBe("type");
    expect(text()).toBe("Typing in Email");

    send({ op: "cursor", x: 240, y: 180, action: "scroll", labelKey: "scrollUp", dir: "up" });
    expect(cur().style.transform).toBe("translate3d(240px, 180px, 0)");
    expect(cur().getAttribute("data-action")).toBe("scroll");
    expect(cur().getAttribute("data-dir")).toBe("up");
    expect(text()).toBe("Scrolling up");

    // Without a target point, typing and scrolling rest in the bottom-right corner.
    send({ op: "cursor", action: "scroll", labelKey: "scrollDown", dir: "down" });
    expect(cur().style.transform).toBe(REST);
    expect(cur().hasAttribute("data-rest")).toBe(true);
    expect(text()).toBe("Scrolling down");
  });

  it("a mouse action glides from rest to the target, says what it does, and answers how long the glide takes", () => {
    send({ op: "cursor", action: "move", labelKey: "reading" });
    const b = send({
      op: "cursor",
      x: 300,
      y: 200,
      action: "click",
      labelKey: "click",
      labelArg: "Sign in",
    });
    expect(cur().hasAttribute("data-rest")).toBe(false);
    expect(text()).toBe("Clicking Sign in");
    expect(cur().style.transform).toBe("translate3d(300px, 200px, 0)");
    expect(b.ms).toBeGreaterThanOrEqual(260);
    expect(b.ms).toBeLessThanOrEqual(450);
    // staying put costs nothing
    expect(send({ op: "cursor", x: 300, y: 200, action: "hover", labelKey: "hoverAny" }).ms).toBe(
      0,
    );
    expect(text()).toBe("Hovering");
    expect(cur().getAttribute("data-action")).toBe("hover");
    // repeated clicks at the same spot still get a short beat so each batch click visibly ripples
    expect(send({ op: "cursor", x: 300, y: 200, action: "click", labelKey: "clickAny" }).ms).toBe(
      80,
    );
  });

  it("the first appearance of a mouse action starts at rest, not at a made-up spot", () => {
    const r = send({ op: "cursor", x: 500, y: 300, action: "click", labelKey: "clickAny" });
    expect(cur().style.transform).toBe("translate3d(500px, 300px, 0)");
    expect(r.ms).toBeGreaterThan(260); // a real glide: the start was the corner
  });

  it("rest -> glide -> ripple -> back to rest ~600 ms later with the status it had", () => {
    send({ op: "cursor", action: "move", labelKey: "reading" });
    const r = send({
      op: "cursor",
      x: 300,
      y: 200,
      action: "click",
      labelKey: "click",
      labelArg: "Sign in",
    });
    expect(cur().classList.contains("click")).toBe(false);
    vi.advanceTimersByTime(r.ms! + 5);
    expect(cur().classList.contains("click")).toBe(true); // the ripple lands as the glide ends
    vi.advanceTimersByTime(560);
    expect(cur().style.transform).toBe("translate3d(300px, 200px, 0)"); // still there: back is ~600 ms after the action
    vi.advanceTimersByTime(60);
    expect(cur().style.transform).toBe(REST);
    expect(cur().hasAttribute("data-rest")).toBe(true);
    expect(cur().classList.contains("click")).toBe(false);
    expect(text()).toBe("Reading the page");
  });

  it("with no earlier status it says 'Working…' back at rest", () => {
    const r = send({
      op: "cursor",
      x: 300,
      y: 200,
      action: "hover",
      labelKey: "hover",
      labelArg: "Menu",
    });
    vi.advanceTimersByTime(r.ms! + 700);
    expect(cur().style.transform).toBe(REST);
    expect(text()).toBe("Working…");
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

  it("a new message in the middle of an action cancels the return and wins (label priority: the latest)", () => {
    const r = send({
      op: "cursor",
      x: 300,
      y: 200,
      action: "click",
      labelKey: "click",
      labelArg: "Pay",
    });
    vi.advanceTimersByTime(r.ms! + 100);
    send({ op: "cursor", action: "move", labelKey: "waiting" });
    expect(text()).toBe("Waiting for the page");
    expect(cur().style.transform).toBe(REST);
    vi.advanceTimersByTime(2000);
    expect(text()).toBe("Waiting for the page"); // the cancelled return does not overwrite it
  });

  it("a step that runs past ~4 s says 'Still working…', repeated pings keep it; waiting stays 'Waiting'", () => {
    send({ op: "cursor", action: "move", labelKey: "reading" });
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(1500);
      send({ op: "cursor", action: "move", labelKey: "reading" });
    }
    expect(text()).toBe("Reading the page");
    vi.advanceTimersByTime(1500);
    send({ op: "cursor", action: "move", labelKey: "reading" }); // 4.5 s into the same step
    expect(text()).toBe("Still working…");
    send({ op: "cursor", action: "move", labelKey: "viewing" }); // a different step: a fresh clock
    expect(text()).toBe("Viewing the page");
    send({ op: "cursor", action: "move", labelKey: "waiting" });
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(1500);
      send({ op: "cursor", action: "move", labelKey: "waiting" });
    }
    expect(text()).toBe("Waiting for the page");
  });

  it('a quiet step (no pings) leaves the cursor up for 3 s only, so it never reaches "Still working…"', () => {
    // a quiet step leaves the cursor up for 3 s only: it fades before that
    send({ op: "cursor", action: "move", labelKey: "checking" });
    vi.advanceTimersByTime(3100);
    expect(cur().classList.contains("on")).toBe(false);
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

  it("fades out a few seconds (3) after the last message and not before", () => {
    send({ op: "cursor", action: "move", labelKey: "reading" });
    vi.advanceTimersByTime(2500);
    expect(cur().classList.contains("on")).toBe(true);
    send({ op: "cursor", action: "move", labelKey: "reading" }); // a new message restarts the clock
    vi.advanceTimersByTime(2500);
    expect(cur().classList.contains("on")).toBe(true);
    vi.advanceTimersByTime(700);
    expect(cur().classList.contains("on")).toBe(false);
    // after a mouse action it fades 3 s after it is back at rest
    const r = send({ op: "cursor", x: 300, y: 200, action: "click", labelKey: "clickAny" });
    vi.advanceTimersByTime(r.ms! + 600 + 460 + 2900);
    expect(cur().classList.contains("on")).toBe(true);
    vi.advanceTimersByTime(300);
    expect(cur().classList.contains("on")).toBe(false);
  });

  it("comes back at rest (not where it faded) for the next message", () => {
    send({ op: "cursor", x: 300, y: 200, action: "hover", labelKey: "hoverAny" });
    vi.advanceTimersByTime(10_000);
    expect(cur().classList.contains("on")).toBe(false);
    send({ op: "cursor", action: "move", labelKey: "reading" });
    expect(cur().style.transform).toBe(REST);
  });

  it("goes away on take over, and for a screenshot (hide / show)", () => {
    send({ op: "cursor", x: 300, y: 300, action: "move", labelKey: "clickAny" });
    send({ op: "set", state: "takeover" });
    expect(cur().classList.contains("on")).toBe(false);
    expect(send({ op: "cursor", x: 1, y: 1, action: "move", labelKey: "clickAny" }).ms).toBe(0); // not while the user drives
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

  it("live: follows a stroke point by point at an even pace, and goes back to rest only once the updates stop", () => {
    send({ op: "cursor", x: 100, y: 100, action: "drag", labelKey: "dragAny" });
    vi.advanceTimersByTime(500);
    for (let i = 1; i <= 20; i++) {
      // a stroke lasting longer than the 600 ms an ordinary action stays out before going back to rest
      const r = send({
        op: "cursor",
        x: 100 + i * 10,
        y: 100 + i * 5,
        action: "drag",
        labelKey: "dragAny",
        live: true,
      });
      expect(r.ms).toBe(0);
      expect(cur().style.transform).toBe(`translate3d(${100 + i * 10}px, ${100 + i * 5}px, 0)`);
      expect(cur().classList.contains("live")).toBe(true);
      expect(cur().hasAttribute("data-rest")).toBe(false);
      vi.advanceTimersByTime(40);
    }
    vi.advanceTimersByTime(1000);
    expect(cur().hasAttribute("data-rest")).toBe(true);
    expect(cur().classList.contains("live")).toBe(false);
  });

  it("live: a pointer that was not showing appears at the point, not dashing in from the corner", () => {
    send({ op: "cursor", x: 300, y: 200, action: "drag", labelKey: "dragAny", live: true });
    expect(cur().style.transform).toBe("translate3d(300px, 200px, 0)");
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
});
