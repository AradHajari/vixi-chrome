import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { defaultDeviceName, detectBrowser, normalizeOrigin, wsUrl } from "../src/background/config";
import { ToolError } from "../src/background/dispatcher";
import { jpegSize } from "../src/background/tools/jpeg";
import { MOD, heldKeys, parseKey } from "../src/background/tools/keymap";
import { isRestrictedUrl } from "../src/background/tools/tabs";

describe("restricted URLs", () => {
  it.each([
    "chrome://settings",
    "chrome-extension://abc/popup.html",
    "edge://flags",
    "about:blank",
    "view-source:https://a.com",
    "https://chromewebstore.google.com/detail/x",
    "https://chrome.google.com/webstore/category",
    "devtools://devtools/x",
    "file:///Users/me/.ssh/config",
  ])("%s is restricted", (u) => expect(isRestrictedUrl(u)).toBe(true));
  it.each(["https://example.com", "http://localhost:3000/a", "https://google.com/webstorefront"])(
    "%s is allowed",
    (u) => expect(isRestrictedUrl(u)).toBe(false),
  );
});

describe("key specs", () => {
  it("holds modifier keys one after the other, each event with the ones already down", () => {
    const keys = heldKeys(MOD.Control | MOD.Shift);
    expect(keys.map((k) => [k.down.type, k.down.key, k.down.modifiers])).toEqual([
      ["rawKeyDown", "Control", MOD.Control],
      ["rawKeyDown", "Shift", MOD.Control | MOD.Shift],
    ]);
    expect(keys.reverse().map((k) => [k.up.type, k.up.key, k.up.modifiers])).toEqual([
      ["keyUp", "Shift", MOD.Control],
      ["keyUp", "Control", 0],
    ]);
    expect(heldKeys(0)).toEqual([]);
  });

  it("parses named keys, characters and modifiers", () => {
    expect(parseKey("Enter").down).toMatchObject({
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      text: "\r",
    });
    expect(parseKey("Tab").down).toMatchObject({
      type: "rawKeyDown",
      key: "Tab",
      windowsVirtualKeyCode: 9,
    });
    const sel = parseKey("Meta+a");
    expect(sel.modifiers).toBe(MOD.Meta);
    expect(sel.down).toMatchObject({ type: "rawKeyDown", code: "KeyA", commands: ["selectAll"] });
    expect(sel.down.text).toBeUndefined();
    expect(parseKey("Shift+Tab").modifiers).toBe(MOD.Shift);
    expect(parseKey("Control+Shift+ArrowLeft").modifiers).toBe(MOD.Control | MOD.Shift);
    expect(parseKey("esc").down.key).toBe("Escape");
    expect(parseKey("a").down).toMatchObject({ type: "keyDown", text: "a", code: "KeyA" });
    expect(parseKey("Shift+a").down).toMatchObject({ text: "A" });
    expect(parseKey("+").down).toMatchObject({ text: "+" });
    expect(() => parseKey("Hyper+x")).toThrow(ToolError);
    expect(() => parseKey("NotAKey")).toThrow(ToolError);
    expect(parseKey("arrowdown").down.key).toBe("ArrowDown");
    expect(parseKey("pageup").down.key).toBe("PageUp");
    expect(parseKey("Meta+z").down.commands).toEqual(["undo"]);
    expect(parseKey("Meta+Shift+z").down.commands).toEqual(["redo"]);
    expect(parseKey("Control+Shift+a").down.commands).toBeUndefined();
  });
});

describe("config", () => {
  it("normalizes server origins and builds the extension socket URL", () => {
    expect(normalizeOrigin("vixi.example.com/x")).toBe("https://vixi.example.com");
    expect(normalizeOrigin("ftp://x")).toBeNull();
    expect(wsUrl("https://vixi.example.com")).toBe("wss://vixi.example.com/ws/browser-extension");
    expect(wsUrl("http://localhost:19990")).toBe("ws://localhost:19990/ws/browser-extension");
  });

  it("names the device after browser and OS", () => {
    expect(
      defaultDeviceName(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit Chrome/131 Safari/537",
      ),
    ).toBe("Chrome on macOS");
    expect(defaultDeviceName("Mozilla/5.0 (Windows NT 10.0) Chrome/131 Edg/131")).toBe(
      "Edge on Windows",
    );
    expect(detectBrowser("Mozilla/5.0 (X11; Linux x86_64) Chrome/131", { brave: {} })).toBe(
      "brave",
    );
    expect(detectBrowser("Mozilla/5.0 Chrome/131 Safari/537 OPR/115")).toBe("opera");
  });
});

describe("jpeg size", () => {
  it("reads dimensions from the SOF marker", () => {
    // SOI, APP0 (len 16), SOF0 (len 17) 600x800, EOI — enough for the header parser.
    const app0 = [0xff, 0xe0, 0x00, 0x10, ...Array(14).fill(0)];
    const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x02, 0x58, 0x03, ...Array(9).fill(0)];
    const bytes = new Uint8Array([0xff, 0xd8, ...app0, ...sof, 0xff, 0xd9]);
    expect(jpegSize(bytes)).toEqual({ width: 600, height: 800 });
    expect(jpegSize(new Uint8Array(deflateSync(Buffer.from("x"))))).toBeNull();
  });
});

describe("page_load_failed", () => {
  it("maps Chrome's error-page texts to one clear code", async () => {
    const { mapScriptingError } = await import("../src/background/tools/page");
    for (const m of [
      "Frame with ID 0 is showing error page",
      "Cannot access chrome-error://chromewebdata/",
      "net::ERR_NAME_NOT_RESOLVED",
    ]) {
      const e = mapScriptingError(new Error(m));
      expect(e.code).toBe("page_load_failed");
      expect(e.message).toContain("mistyped");
    }
    expect(mapScriptingError(new Error("Cannot access a chrome:// URL")).code).toBe(
      "restricted_url",
    );
  });
  it("a tab on chrome-error:// is page_load_failed, not restricted", async () => {
    const { assertScriptable } = await import("../src/background/tools/tabs");
    expect(() =>
      assertScriptable({ id: 1, url: "chrome-error://chromewebdata/" } as chrome.tabs.Tab),
    ).toThrow(/didn't load/);
  });
});
