import { afterEach, describe, expect, it, vi } from "vitest";
import { keyMayOpenPopup } from "../src/background/tools/act";
import type { Scope } from "../src/background/tools/common";
import {
  STATUS,
  aim,
  clipName,
  cursorLabel,
  follower,
  hostLabel,
  safeName,
  showStatus,
} from "../src/background/tools/cursor";
import { CURSOR_STRINGS, LOCALES, STRINGS } from "../src/page/overlay-i18n";
import type { OverlayMsg } from "../src/page/overlay";

describe("cursor labels", () => {
  it("names the element being clicked, hovered or dragged", () => {
    expect(cursorLabel("click", {}, { name: "Sign in" })).toEqual({
      labelKey: "click",
      labelArg: "Sign in",
    });
    expect(cursorLabel("hover", {}, { name: "Menu" })).toEqual({
      labelKey: "hover",
      labelArg: "Menu",
    });
    expect(cursorLabel("drag", {}, { name: "Card 3" })).toEqual({
      labelKey: "drag",
      labelArg: "Card 3",
    });
  });

  it("says only what it does when the element has no name or there is none (a point)", () => {
    expect(cursorLabel("click", {})).toEqual({ labelKey: "clickAny" });
    expect(cursorLabel("click", {}, { name: "   " })).toEqual({ labelKey: "clickAny" });
    expect(cursorLabel("hover", {})).toEqual({ labelKey: "hoverAny" });
    expect(cursorLabel("drag", {})).toEqual({ labelKey: "dragAny" });
    expect(cursorLabel("type", {})).toEqual({ labelKey: "typeAny" });
  });

  it("truncates a long name to 40 characters with an ellipsis and flattens whitespace and control characters", () => {
    const long = "Subscribe to the newsletter and get a free copy of our quarterly report";
    const l = cursorLabel("click", {}, { name: long });
    expect(l.labelArg!.length).toBe(40);
    expect(l.labelArg!.endsWith("…")).toBe(true);
    expect(clipName("  a\n\tb \u0000c​d  ")).toBe("a b c d");
    expect(clipName(42)).toBe("");
  });

  it("types into a named field, and says only 'Password' for a password field (never the text)", () => {
    expect(cursorLabel("type", { text: "hunter2" }, { name: "Email" })).toEqual({
      labelKey: "type",
      labelArg: "Email",
    });
    const pw = cursorLabel("type", { text: "hunter2" }, { name: "Password", secret: "password" });
    expect(pw).toEqual({ labelKey: "typePw" });
    expect(JSON.stringify(pw)).not.toContain("hunter2");
    // other secret-looking fields (card, one-time code): the name stays out too
    expect(
      cursorLabel("type", { text: "4242424242424242" }, { name: "Card number", secret: "hidden" }),
    ).toEqual({ labelKey: "typeAny" });
    expect(cursorLabel("click", {}, { name: "Card number", secret: "hidden" })).toEqual({
      labelKey: "clickAny",
    });
  });

  it("never shows a name that looks like a credential", () => {
    expect(safeName("sk-live_abcdefghijklmnop1234")).toBe("");
    expect(safeName("eyJhbGciOiJIUzI1NiJ9.payload.sig")).toBe("");
    expect(safeName("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")).toBe("");
    expect(safeName("Sign in with Google")).toBe("Sign in with Google");
  });

  it("double click, right click and select have their own words", () => {
    expect(cursorLabel("click", { double: true }, { name: "Row 2" })).toEqual({
      labelKey: "dblclick",
      labelArg: "Row 2",
    });
    expect(cursorLabel("click", { double: true })).toEqual({ labelKey: "dblclickAny" });
    expect(cursorLabel("click", { button: "right" }, { name: "File" })).toEqual({
      labelKey: "rightclick",
      labelArg: "File",
    });
    expect(cursorLabel("click", { button: "right" })).toEqual({ labelKey: "rightclickAny" });
    expect(cursorLabel("select", {}, { name: "Fruit" })).toEqual({
      labelKey: "select",
      labelArg: "Fruit",
    });
    expect(cursorLabel("select", {})).toEqual({ labelKey: "selectAny" });
  });

  it("scrolls up / down / to the top / to the bottom", () => {
    expect(cursorLabel("scroll", { direction: "down" })).toEqual({
      labelKey: "scrollDown",
      dir: "down",
    });
    expect(cursorLabel("scroll", { direction: "up" })).toEqual({ labelKey: "scrollUp", dir: "up" });
    expect(cursorLabel("scroll", { direction: "top" })).toEqual({
      labelKey: "scrollTop",
      dir: "up",
    });
    expect(cursorLabel("scroll", { to: "bottom" })).toEqual({
      labelKey: "scrollBottom",
      dir: "down",
    });
    expect(cursorLabel("scroll", { dy: -300 })).toEqual({ labelKey: "scrollUp", dir: "up" });
    expect(cursorLabel("scroll", { dy: 300 })).toEqual({ labelKey: "scrollDown", dir: "down" });
    expect(cursorLabel("scroll", {})).toEqual({ labelKey: "scrollDown", dir: "down" });
  });

  it("names a key press, except a single character (it may be part of something typed)", () => {
    expect(cursorLabel("press", { key: "Enter" })).toEqual({
      labelKey: "press",
      labelArg: "Enter",
    });
    expect(cursorLabel("press", { key: "Meta+Shift+Tab" })).toEqual({
      labelKey: "press",
      labelArg: "Meta+Shift+Tab",
    });
    expect(cursorLabel("press", { key: "p" })).toEqual({ labelKey: "pressAny" });
    expect(cursorLabel("press", { key: "Shift+p" })).toEqual({ labelKey: "pressAny" });
    expect(cursorLabel("press", {})).toEqual({ labelKey: "pressAny" });
  });

  it("navigates: the host only (no path, query, credentials or 'www.'), back / forward / reload", () => {
    expect(cursorLabel("navigate", { url: "https://www.github.com/org/repo?token=abc#x" })).toEqual(
      { labelKey: "open", labelArg: "github.com" },
    );
    expect(cursorLabel("navigate", { url: "example.org/login" })).toEqual({
      labelKey: "open",
      labelArg: "example.org",
    });
    expect(cursorLabel("navigate", { url: "https://user:pass@secret.example.com/" })).toEqual({
      labelKey: "open",
      labelArg: "secret.example.com",
    });
    expect(cursorLabel("navigate", { url: "javascript:alert(1)" })).toEqual({
      labelKey: "openAny",
    });
    expect(cursorLabel("navigate", { action: "back" })).toEqual({ labelKey: "back" });
    expect(cursorLabel("navigate", { action: "forward" })).toEqual({ labelKey: "forward" });
    expect(cursorLabel("navigate", { action: "reload" })).toEqual({ labelKey: "reload" });
    expect(hostLabel("")).toBe("");
  });
});

describe("cursor strings", () => {
  it("every locale has every key, and {0} appears exactly where an argument is used", () => {
    const keys = Object.keys(CURSOR_STRINGS.en!);
    expect(Object.keys(CURSOR_STRINGS).sort()).toEqual(Object.keys(STRINGS).sort());
    for (const loc of LOCALES) {
      for (const k of keys) {
        const s = (CURSOR_STRINGS[loc] as Record<string, string>)[k];
        expect(s, `${loc}.${k}`).toBeTruthy();
        const want = [
          "click",
          "type",
          "hover",
          "drag",
          "press",
          "open",
          "dblclick",
          "rightclick",
          "select",
        ].includes(k);
        expect(s!.includes("{0}"), `${loc}.${k}`).toBe(want);
      }
    }
  });
});

type Cursor = Omit<OverlayMsg, "type" | "op">;
/** A tab whose page answers cursor messages with `ms` of glide. */
function onScreen(o: { ms?: number; active?: boolean; window?: string; batch?: boolean } = {}) {
  vi.stubGlobal("chrome", {
    tabs: { get: async () => ({ active: o.active ?? true, windowId: 1 }) },
    windows: { get: async () => ({ state: o.window ?? "normal" }) },
  });
  const sent: Cursor[] = [];
  const said: Array<string | undefined> = [];
  const workspace = {
    cursor: async (_tab: number, _session: string | undefined, m: Cursor) => {
      sent.push(m);
      return o.ms ?? 0;
    },
    status: async (_tab: number, _session?: string, key?: string) => void said.push(key),
  };
  const s = {
    d: { workspace },
    t: { id: 1 },
    ctx: o.batch ? { batch: { more: true } } : {},
    signal: new AbortController().signal,
  } as unknown as Scope;
  return { sent, said, s };
}

describe("aim: the cursor goes to what an action is for, before the action", () => {
  afterEach(() => vi.unstubAllGlobals());
  const took = async (p: Promise<unknown>) => {
    const started = Date.now();
    await p;
    return Date.now() - started;
  };

  it("waits until the cursor has arrived, in a batch too, and says that it did", async () => {
    const { sent, s } = onScreen({ ms: 160, batch: true });
    let waited = false;
    const ms = await took(
      aim(s, "click", {}, { x: 120, y: 80, name: "Save" }).then((w) => (waited = w)),
    );
    expect(sent).toEqual([
      { action: "click", labelKey: "click", labelArg: "Save", x: 120, y: 80, brief: true },
    ]);
    expect(waited).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(155);
  });

  it("does not wait where nobody can see it, or without a point to go to", async () => {
    for (const hidden of [{ active: false }, { window: "minimized" }]) {
      const { sent, s } = onScreen({ ms: 700, ...hidden });
      expect(await took(aim(s, "click", {}, { x: 120, y: 80 }))).toBeLessThan(300);
      expect(sent).toHaveLength(1);
    }
    const { sent, s } = onScreen({ ms: 700 });
    const url = "https://example.com/a?b=1";
    expect(await took(aim(s, "navigate", { url }))).toBeLessThan(300);
    expect(sent).toEqual([{ action: "move", labelKey: "open", labelArg: "example.com" }]);
  });

  it("never sends typed text, and never a point where there is none", async () => {
    const { sent, s } = onScreen();
    await aim(s, "type", { text: "secret" }, { x: 50, y: 60 });
    await aim(s, "scroll", { direction: "up" });
    expect(sent).toEqual([
      { action: "type", labelKey: "typeAny", x: 50, y: 60 },
      { action: "scroll", labelKey: "scrollUp", dir: "up" },
    ]);
  });

  it("double click and right click are their own mouse actions", async () => {
    const { sent, s } = onScreen();
    await aim(s, "click", { double: true }, { x: 5, y: 6 });
    await aim(s, "click", { button: "right" }, { x: 5, y: 6 });
    expect(sent[0]).toMatchObject({ action: "dblclick", labelKey: "dblclickAny", x: 5, y: 6 });
    expect(sent[1]).toMatchObject({ action: "rightclick", labelKey: "rightclickAny", x: 5, y: 6 });
  });

  it("never fails the tool call when the page cannot show a cursor", async () => {
    const { s } = onScreen();
    (s.d.workspace as unknown as { cursor: unknown }).cursor = () =>
      Promise.reject(new Error("boom"));
    await expect(aim(s, "click", {}, { x: 1, y: 2 })).resolves.toBe(false);
  });

  it("follows a moving pointer about 25 times a second, and only where it can be seen", async () => {
    const stroke = async (o: Parameters<typeof onScreen>[0]) => {
      const { sent, s } = onScreen(o);
      const follow = await follower(s, "dragAny");
      for (let x = 0; x < 50; x++) follow({ x, y: 0 });
      follow({ x: 50, y: 0 }, true); // the end of the stroke always shows
      return sent.map((m) => m.x);
    };
    expect(await stroke({})).toEqual([0, 50]);
    expect(await stroke({ active: false })).toEqual([]);
  });
});

it("keyMayOpenPopup only watches for popups on Enter/Space, not editing shortcuts like Meta+a or Ctrl+c", () => {
  for (const key of ["Enter", "Return", "Meta+Enter", "Space"])
    expect(keyMayOpenPopup(key), key).toBe(true);
  for (const key of ["Meta+a", "Control+c", "Control+v", "Meta+z", "Tab", "Escape"])
    expect(keyMayOpenPopup(key), key).toBe(false);
});

describe("what the bar says about a step that points nowhere", () => {
  afterEach(() => vi.useRealTimers());

  it("has words in every language for the tools that only read or wait", () => {
    for (const tool of "snapshot text screenshot dom find evaluate wait console errors network dialog".split(
      " ",
    ))
      expect(STATUS[`browser.${tool}`], tool).toBeTruthy();
    for (const [loc, table] of Object.entries(CURSOR_STRINGS))
      for (const key of [...Object.values(STATUS), "stillWorking" as const])
        expect(table[key], `${loc}.${key}`).toBeTruthy();
  });

  it("says it for as long as the step runs", () => {
    vi.useFakeTimers();
    const { said, s } = onScreen();
    const end = showStatus(s.d, 1, "a", "browser.wait");
    expect(said).toEqual(["waiting"]);
    vi.advanceTimersByTime(5_000);
    expect(said).toEqual(["waiting", "waiting"]); // or the page takes it down
    end();
    vi.advanceTimersByTime(60_000);
    expect(said).toEqual(["waiting", "waiting", undefined]);
  });

  it("says nothing about an action, which has the cursor, unless it takes long", () => {
    vi.useFakeTimers();
    const { said, s } = onScreen();
    showStatus(s.d, 1, "a", "browser.click")();
    const end = showStatus(s.d, 1, "a", "browser.click");
    vi.advanceTimersByTime(3_900);
    expect(said).toEqual([]);
    vi.advanceTimersByTime(200);
    end();
    expect(said).toEqual(["stillWorking", undefined]);
  });
});
