import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BATCH_GLIDE_CAP_MS,
  aim,
  clipName,
  cursorLabel,
  hostLabel,
  safeName,
} from "../src/background/tools/cursor";
import { keyMayOpenPopup } from "../src/background/tools/index";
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

describe("aim (the message flow of a tool call)", () => {
  afterEach(() => vi.unstubAllGlobals());
  function deps(state: "active" | "takeover" = "active", ms = 0, shown = true) {
    vi.stubGlobal("chrome", { tabs: { get: async () => ({ active: shown }) } });
    const sent: Array<Omit<OverlayMsg, "type" | "op">> = [];
    const workspace = {
      stateOf: () => state,
      cursor: async (_tab: number, m: Omit<OverlayMsg, "type" | "op">) => {
        sent.push(m);
        return ms;
      },
    };
    return { sent, d: { workspace } as never };
  }

  it("sends a cursor message with the label and the point for {x, y} and waits for the glide", async () => {
    const { sent, d } = deps("active", 30);
    const t0 = Date.now();
    await aim(d, 1, "click", { x: 120, y: 80 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(sent).toEqual([{ action: "click", labelKey: "clickAny", x: 120, y: 80 }]);
  });

  it("does not wait for a glide nobody sees in a background tab", async () => {
    const { sent, d } = deps("active", 5000, false);
    const t0 = Date.now();
    await aim(d, 1, "click", { x: 120, y: 80 });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(sent).toHaveLength(1);
  });

  it("does not wait when asked not to, and sends no point for a call without a target", async () => {
    const { sent, d } = deps("active", 5000);
    const t0 = Date.now();
    await aim(d, 1, "navigate", { url: "https://example.com/a?b=1" }, { wait: false });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(sent).toEqual([{ action: "move", labelKey: "open", labelArg: "example.com" }]);
  });

  it("a drag by an offset ends that far from its start", async () => {
    const { sent, d } = deps();
    await aim(
      d,
      1,
      "drag",
      { from: { x: 10, y: 20 }, dx: 100, dy: -5 },
      { spec: { x: 10, y: 20 } },
    );
    expect(sent[0]).toMatchObject({ action: "drag", x: 10, y: 20, to: { x: 110, y: 15 } });
  });

  it("typing and scrolling carry coordinates when targeted, and rest when untargeted (never leaking typed text)", async () => {
    const { sent, d } = deps();
    await aim(d, 1, "type", { x: 50, y: 60, text: "secret" });
    await aim(d, 1, "scroll", { x: 50, y: 60, direction: "down" }, { wait: false });
    await aim(d, 1, "scroll", { direction: "up" }, { wait: false });
    expect(sent[0]).toEqual({ action: "type", labelKey: "typeAny", x: 50, y: 60 });
    expect(sent[1]).toMatchObject({ action: "scroll", labelKey: "scrollDown", x: 50, y: 60 });
    expect(sent[2]).toMatchObject({ action: "scroll", labelKey: "scrollUp" });
    expect(sent[2]).not.toHaveProperty("x");
    expect(JSON.stringify(sent)).not.toContain("secret");
  });

  it("double click and right click are their own mouse actions", async () => {
    const { sent, d } = deps();
    await aim(d, 1, "click", { x: 5, y: 6, double: true });
    await aim(d, 1, "click", { x: 5, y: 6, button: "right" });
    expect(sent[0]).toMatchObject({ action: "dblclick", labelKey: "dblclickAny", x: 5, y: 6 });
    expect(sent[1]).toMatchObject({ action: "rightclick", labelKey: "rightclickAny", x: 5, y: 6 });
  });

  it("caps glide wait to maxWaitMs (used for snappy active-tab chrome_batch steps)", async () => {
    const { sent, d } = deps("active", 450);
    const t0 = Date.now();
    await aim(d, 1, "click", { x: 120, y: 80 }, { maxWaitMs: 30 });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(25);
    expect(elapsed).toBeLessThan(200);
    expect(BATCH_GLIDE_CAP_MS).toBeLessThanOrEqual(100);
    expect(sent).toHaveLength(1);
  });

  it("keyMayOpenPopup only watches for popups on Enter/Space, not editing shortcuts like Meta+a or Ctrl+c", () => {
    expect(keyMayOpenPopup("Enter")).toBe(true);
    expect(keyMayOpenPopup("Return")).toBe(true);
    expect(keyMayOpenPopup("Meta+Enter")).toBe(true);
    expect(keyMayOpenPopup("Space")).toBe(true);
    expect(keyMayOpenPopup("Meta+a")).toBe(false);
    expect(keyMayOpenPopup("Control+c")).toBe(false);
    expect(keyMayOpenPopup("Control+v")).toBe(false);
    expect(keyMayOpenPopup("Meta+z")).toBe(false);
    expect(keyMayOpenPopup("Tab")).toBe(false);
    expect(keyMayOpenPopup("Escape")).toBe(false);
  });

  it("shows nothing while the user has the tab", async () => {
    const { sent, d } = deps("takeover");
    await aim(d, 1, "click", { x: 1, y: 2 });
    expect(sent).toEqual([]);
  });

  it("never fails the tool call when the page cannot show a cursor", async () => {
    const d = {
      workspace: {
        stateOf: () => "active",
        cursor: async () => {
          throw new Error("boom");
        },
      },
    } as never;
    await expect(aim(d, 1, "click", { x: 1, y: 2 })).resolves.toBeNull();
  });
});

describe("look labels (read-only steps)", () => {
  it("every look label exists in every locale", async () => {
    const { CURSOR_STRINGS } = await import("../src/page/overlay-i18n");
    const { LOOK_LABEL } = await import("../src/background/tools/cursor");
    for (const [loc, table] of Object.entries(CURSOR_STRINGS)) {
      for (const key of new Set(Object.values(LOOK_LABEL)))
        expect(table[key], `${loc}.${key}`).toBeTruthy();
    }
  });
  it("covers the tools that only read or wait", async () => {
    const { LOOK_LABEL } = await import("../src/background/tools/cursor");
    expect(LOOK_LABEL["browser.snapshot"]).toBe("reading");
    expect(LOOK_LABEL["browser.screenshot"]).toBe("viewing");
    expect(LOOK_LABEL["browser.find"]).toBe("searching");
    expect(LOOK_LABEL["browser.evaluate"]).toBe("working");
    expect(LOOK_LABEL["browser.upload"]).toBe("upload");
    expect(LOOK_LABEL["browser.wait"]).toBe("waiting");
    expect(LOOK_LABEL["browser.click"]).toBeUndefined();
  });
  it("leaves no tab tool without a word on screen (the pointer tools set their own)", async () => {
    const { LOOK_LABEL } = await import("../src/background/tools/cursor");
    for (const name of ["console", "errors", "network", "dialog"])
      expect(LOOK_LABEL[`browser.${name}`], name).toBeTruthy();
  });
});
