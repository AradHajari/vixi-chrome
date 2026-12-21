// @vitest-environment happy-dom
// The v4 page-agent abilities (docs/BROWSER-PARITY.md): filtered snapshots, main-content text, click modifiers / triple click, key
// sequences with repeat, scroll at a point, find by description, form_input; plus the pure helpers behind the new tool arguments.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cdpClick, isIllegalReturn, keySequence, scriptPlan } from "../src/background/tools/common";
import { modMask } from "../src/background/tools/keymap";
import { joinGroup, moreTabs } from "../src/background/tools/manage";
import { groupList } from "../src/background/tools/tabs";
import { type ConsoleEntry, TabLog, userRegex } from "../src/background/tools/logs";
import { recorder } from "../src/background/tools/record";

const SRC = readFileSync(join(__dirname, "../src/page/agent.js"), "utf8");
type Agent = Record<string, (a?: unknown) => string> & { version: string };
const agent = () => (window as unknown as { __vixiAgent: Agent }).__vixiAgent;
const call = (fn: string, a: unknown = {}) => JSON.parse(agent()[fn]!(JSON.stringify(a)));

function install(html: string) {
  delete (window as unknown as { __vixiAgent?: unknown }).__vixiAgent;
  document.title = "Fixture";
  document.body.innerHTML = html;
  // eslint-disable-next-line no-eval
  return (0, eval)(SRC);
}
const refFor = (snapshot: string, needle: string) => {
  const line = snapshot.split("\n").find((l) => l.includes(needle));
  const m = line && /\[ref=(e\d+)\]/.exec(line);
  if (!m) throw new Error(`no ref for ${needle} in\n${snapshot}`);
  return m[1]!;
};

const FORM = `
  <header><nav aria-label="Main"><a href="/home">Home</a> <a href="/docs">Docs</a></nav></header>
  <main>
    <h1>Checkout</h1>
    <p>Fill in your details below.</p>
    <form id="f">
      <label for="email">Email address</label>
      <input id="email" name="email" type="email" placeholder="you@example.com">
      <input id="q" type="search" placeholder="Search products" aria-label="Search">
      <label><input type="checkbox" id="news"> Send me news</label>
      <label><input type="radio" name="ship" id="r1" value="std"> Standard</label>
      <label><input type="radio" name="ship" id="r2" value="exp"> Express shipping</label>
      <select id="country" name="country" aria-label="Country"><option value="us">United States</option><option value="ca">Canada</option></select>
      <select id="tags" multiple aria-label="Tags"><option value="a">Alpha</option><option value="b">Beta</option><option value="c">Gamma</option></select>
      <input id="when" type="date" aria-label="Delivery date">
      <input id="pw" type="password" aria-label="Password">
      <textarea id="msg" aria-label="Message"></textarea>
      <div id="rte" contenteditable="true" aria-label="Notes"></div>
      <button id="go" type="submit">Place order</button>
      <button id="cancel" type="button">Cancel order</button>
    </form>
  </main>`;

describe("page agent v4", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    delete (document.documentElement as unknown as Record<string, unknown>).getBoundingClientRect;
    delete (document as unknown as Record<string, unknown>).elementFromPoint;
  });

  it("the file has no Unicode noncharacters (Chrome refuses a content script that is not valid UTF-8)", () => {
    expect(/[\uFFFE\uFFFF]/.test(SRC)).toBe(false);
  });

  it("is version 6", () => {
    expect(install("<p>x</p>")).toBe("7");
    expect(agent().version).toBe("7");
  });

  it("snapshot filter=interactive keeps only lines with a ref; depth drops what is nested deeper", () => {
    install(FORM);
    const all = call("snapshot").snapshot as string;
    const inter = call("snapshot", { filter: "interactive" }).snapshot as string;
    expect(all).toContain('heading "Checkout"');
    expect(inter).not.toContain("heading");
    expect(inter).not.toContain("- text:");
    expect(inter.split("\n").every((l) => l.includes("[ref="))).toBe(true);
    expect(inter).toContain('button "Place order"');
    expect(inter.length).toBeLessThan(all.length);
    const shallow = call("snapshot", { depth: 0 }).snapshot as string;
    expect(shallow.split("\n").every((l) => !l.startsWith(" "))).toBe(true);
    expect(shallow.length).toBeLessThan(all.length);
  });

  it("text main=true returns the article, with the page heading, not menus and footers", () => {
    const filler = "The quick brown fox jumps over the lazy dog. ".repeat(10);
    install(
      `<nav><a href="/a">Menu A</a><a href="/b">Menu B</a></nav><h1>Big story</h1><article><p>${filler}</p></article><footer>Copyright junk</footer>`,
    );
    const r = call("text", { main: true });
    expect(r.main).toBe("article");
    expect(r.text).toContain("Big story");
    expect(r.text).toContain("quick brown fox");
    expect(r.text).not.toContain("Menu A");
    expect(r.text).not.toContain("Copyright junk");
    const whole = call("text").text as string;
    expect(whole).toContain("Menu A");
    // no content block: the whole page text
    install("<p>short page</p>");
    expect(call("text", { main: true }).main).toBe("page");
  });

  it("click: modifiers ride on the events, clicks=3 gives detail 3 and dblclick", () => {
    install('<button id="b">Go</button>');
    const seen: string[] = [];
    const b = document.getElementById("b")!;
    for (const t of ["click", "dblclick"])
      b.addEventListener(t, (e) => {
        const m = e as MouseEvent;
        seen.push(`${t}:${m.detail}:${m.metaKey ? "meta" : ""}${m.shiftKey ? "shift" : ""}`);
      });
    const s = call("snapshot").snapshot as string;
    expect(
      call("click", { ref: refFor(s, '"Go"'), modifiers: ["cmd", "shift"], clicks: 3 }),
    ).toMatchObject({ clicked: true });
    expect(seen).toEqual([
      "click:1:metashift",
      "click:2:metashift",
      "click:3:metashift",
      "dblclick:2:metashift",
    ]);
    // the synthetic path (Safari) selects the paragraph itself, as the browser's own triple click does
    install('<p id="p">One whole paragraph of text.</p>');
    call("click", { selector: "#p", clicks: 3 });
    expect(String(window.getSelection())).toContain("One whole paragraph of text.");
  });

  it("press: a sequence of keys, repeated", () => {
    install('<input id="t" value="abcdef">');
    const t = document.getElementById("t") as HTMLInputElement;
    t.focus();
    t.setSelectionRange(6, 6);
    expect(call("press", { key: "Backspace", repeat: 3 })).toEqual({ pressed: true, repeat: 3 });
    expect(t.value).toBe("abc");
    expect(call("press", { key: "Meta+a Backspace" })).toEqual({ pressed: true });
    expect(t.value).toBe("");
  });

  it("scroll: amount ticks of 100 px, and the pane under a point", () => {
    install(
      '<div id="pane" style="overflow-y:auto;overflow-x:hidden;height:100px"><div style="height:1000px">tall</div></div><p>page</p>',
    );
    // happy-dom does no layout: say the page has some, so the agent trusts the sizes below
    document.documentElement.getBoundingClientRect = () =>
      ({
        width: 800,
        height: 600,
        top: 0,
        left: 0,
        right: 800,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const pane = document.getElementById("pane")!;
    Object.defineProperty(pane, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(pane, "clientHeight", { value: 100, configurable: true });
    const spy = { y: 0 };
    Object.defineProperty(pane, "scrollTop", {
      get: () => spy.y,
      set: (v: number) => {
        spy.y = v;
      },
      configurable: true,
    });
    // happy-dom has no elementFromPoint layout: point the lookup at the pane
    (document as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => pane;
    const r = call("scroll", { x: 10, y: 10, direction: "down", amount: 2 });
    expect(spy.y).toBe(200);
    expect(r.scroll_y).toBe(200);
    call("scroll", { x: 10, y: 10, direction: "up", amount: 1 });
    expect(spy.y).toBe(100);
  });

  it("scroll with wheel_events (Safari): the page gets a WheelEvent first; a page that prevents it is not scrolled natively", () => {
    install(
      '<div id="pane" style="overflow-y:auto;overflow-x:hidden;height:100px"><div style="height:1000px">tall</div></div><p>page</p>',
    );
    document.documentElement.getBoundingClientRect = () =>
      ({
        width: 800,
        height: 600,
        top: 0,
        left: 0,
        right: 800,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const pane = document.getElementById("pane")!;
    Object.defineProperty(pane, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(pane, "clientHeight", { value: 100, configurable: true });
    const spy = { y: 0 };
    Object.defineProperty(pane, "scrollTop", {
      get: () => spy.y,
      set: (v: number) => {
        spy.y = v;
      },
      configurable: true,
    });
    (document as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => pane;
    const seen: number[] = [];
    pane.addEventListener("wheel", (e) => {
      seen.push((e as WheelEvent).deltaY);
    });
    const r = call("scroll", { x: 10, y: 10, direction: "down", amount: 2, wheel_events: true });
    expect(seen).toEqual([200]);
    expect(spy.y).toBe(200);
    expect(r.wheel_event).toBe(true);
    expect(r.wheel_handled).toBeUndefined();
    pane.addEventListener("wheel", (e) => e.preventDefault()); // a map / virtual list that takes the wheel itself
    const h = call("scroll", { x: 10, y: 10, direction: "down", amount: 1, wheel_events: true });
    expect(spy.y).toBe(200);
    expect(h.wheel_handled).toBe(true);
    // without the flag (the extension: its wheel is a real CDP one) nothing is dispatched
    seen.length = 0;
    call("scroll", { x: 10, y: 10, direction: "up", amount: 1 });
    expect(seen).toEqual([]);
  });

  it("hover fires the pointer chain on the element and its parents, and leave / out on what it left", () => {
    install('<nav id="menu"><button id="a">A</button></nav><p id="b">B</p>');
    document.documentElement.getBoundingClientRect = () =>
      ({
        width: 800,
        height: 600,
        top: 0,
        left: 0,
        right: 800,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const log: string[] = [];
    for (const id of ["menu", "a", "b"]) {
      const el = document.getElementById(id)!;
      for (const t of [
        "pointerenter",
        "mouseenter",
        "pointerover",
        "mouseover",
        "mousemove",
        "pointerout",
        "mouseout",
        "pointerleave",
        "mouseleave",
      ]) {
        el.addEventListener(t, (e) => {
          if (e.target === el || t.endsWith("enter") || t.endsWith("leave")) log.push(id + ":" + t);
        });
      }
    }
    call("hover", { selector: "#a" });
    expect(log).toEqual(
      expect.arrayContaining([
        "menu:mouseenter",
        "a:mouseenter",
        "a:mouseover",
        "a:mousemove",
        "menu:pointerenter",
      ]),
    );
    log.length = 0;
    call("hover", { selector: "#b" });
    expect(log).toEqual(
      expect.arrayContaining([
        "a:mouseout",
        "a:pointerout",
        "a:mouseleave",
        "menu:mouseleave",
        "b:mouseenter",
        "b:mouseover",
      ]),
    );
  });

  it("groupList and moreTabs: the one shape every backend answers with", () => {
    expect(
      groupList(
        [
          { id: 1, groupId: 5 },
          { id: 2, groupId: 5 },
          { id: 3, groupId: -1 },
          { id: 4, groupId: 6 },
        ],
        [
          { id: 5, title: "Vixi", color: "red" },
          { id: 6, title: "Shop", color: "blue" },
          { id: 7, title: "Empty" },
        ],
      ),
    ).toEqual([
      { name: "Vixi", color: "red", tabs: ["1", "2"] },
      { name: "Shop", color: "blue", tabs: ["4"] },
    ]);
    expect(moreTabs(["4", 5, "x", 3, "3"], 3)).toEqual([4, 5]);
    expect(moreTabs(undefined, 3)).toEqual([]);
  });

  it("find query ranks elements by name, role, placeholder and id; all words must match first", () => {
    install(FORM);
    const q = (query: string) => call("find", { query });
    expect(q("search box").matches[0]).toMatchObject({ role: "searchbox", name: "Search" });
    expect(q("place order button").matches[0]).toMatchObject({
      role: "button",
      name: "Place order",
    });
    expect(q("Cancel").matches[0].name).toBe("Cancel order");
    expect(q("email field").matches[0]).toMatchObject({ role: "textbox" });
    expect(q("express shipping radio").matches[0]).toMatchObject({ role: "radio" });
    expect(q("country dropdown").matches[0]).toMatchObject({ role: "combobox", name: "Country" });
    const none = q("zebra unicorn");
    expect(none.count).toBe(0);
    expect(none.note).toContain("nothing on the page");
    // refs are real: usable by the other tools
    expect(call("click", { ref: q("cancel").matches[0].ref })).toMatchObject({ clicked: true });
    // text find still works and is untouched
    expect(call("find", { text: "Checkout" }).count).toBeGreaterThan(0);
    expect(call("find", {}).error.message).toContain("query");
  });

  it("form_input: text, number-like, select by value or label, multi-select, checkbox, radio group, date, contenteditable", () => {
    install(FORM);
    const s = call("snapshot").snapshot as string;
    const set = (needle: string, value: unknown) =>
      call("form_input", { ref: refFor(s, needle), value });
    expect(set('"Email address"', "a@b.co")).toMatchObject({ set: true, value: "a@b.co" });
    expect((document.getElementById("email") as HTMLInputElement).value).toBe("a@b.co");
    expect(set('"Country"', "Canada")).toMatchObject({ set: true, kind: "select", value: "ca" });
    expect((document.getElementById("country") as HTMLSelectElement).value).toBe("ca");
    expect(set('"Country"', "us")).toMatchObject({ value: "us" });
    const multi = set('"Tags"', ["Alpha", "c"]);
    expect(multi).toMatchObject({ set: true, kind: "multiselect", value: ["a", "c"] });
    expect(
      [...(document.getElementById("tags") as HTMLSelectElement).selectedOptions].map(
        (o) => o.value,
      ),
    ).toEqual(["a", "c"]);
    expect(set('"Send me news"', true)).toMatchObject({ set: true, checked: true });
    expect((document.getElementById("news") as HTMLInputElement).checked).toBe(true);
    expect(set('"Send me news"', false)).toMatchObject({ checked: false });
    expect(set('"Send me news"', "yes")).toMatchObject({ checked: true });
    // a radio group by value, and by label, from any radio of the group
    expect(set('"Standard"', "exp")).toMatchObject({ set: true, kind: "radio", checked: true });
    expect((document.getElementById("r2") as HTMLInputElement).checked).toBe(true);
    expect(set('"Standard"', "Standard")).toMatchObject({ checked: true });
    expect((document.getElementById("r1") as HTMLInputElement).checked).toBe(true);
    expect(
      call("form_input", { ref: refFor(s, '"Standard"'), value: false }).error.message,
    ).toContain("cannot be unchecked");
    expect(set('"Delivery date"', "2026-11-23")).toMatchObject({ set: true, value: "2026-11-23" });
    expect(set('"Delivery date"', "next tuesday")).toMatchObject({ set: false });
    expect(set('"Message"', "hello")).toMatchObject({ kind: "textarea", value: "hello" });
    expect(set('"Notes"', "rich text")).toMatchObject({ kind: "editable" });
    expect(document.getElementById("rte")!.textContent).toBe("rich text");
    // a password field is set but never echoed
    const pw = set('"Password"', "hunter2");
    expect(pw.value).toBe("••••");
    expect(JSON.stringify(pw)).not.toContain("hunter2");
    // errors say what to do next
    expect(
      call("form_input", { ref: refFor(s, '"Country"'), value: "Atlantis" }).error.message,
    ).toContain("options:");
    expect(
      call("form_input", { ref: refFor(s, '"Place order"'), value: "x" }).error.message,
    ).toContain("not a form control");
    expect(call("form_input", { ref: refFor(s, '"Email address"') }).error.message).toContain(
      "value is required",
    );
    expect(call("form_input", { ref: "e9999", value: "x" }).error.code).toBe("no_element");
  });

  it("form_input fires input and change so framework forms notice", () => {
    install(
      '<input id="t"><select id="s"><option value="a">A</option><option value="b">B</option></select>',
    );
    const log: string[] = [];
    for (const id of ["t", "s"])
      for (const ev of ["input", "change"])
        document.getElementById(id)!.addEventListener(ev, () => log.push(`${id}:${ev}`));
    call("form_input", { selector: "#t", value: "x" });
    call("form_input", { selector: "#s", value: "b" });
    expect(log).toEqual(["t:input", "t:change", "s:input", "s:change"]);
  });

  it("upload by coordinates drops onto the element at that point", () => {
    install('<div id="zone">Drop here</div>');
    const zone = document.getElementById("zone")!;
    (document as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => zone;
    const got: string[] = [];
    for (const t of ["dragenter", "dragover", "drop"]) zone.addEventListener(t, () => got.push(t));
    const r = call("upload", {
      x: 5,
      y: 5,
      files: [{ name: "a.txt", mime: "text/plain", data_b64: btoa("hi") }],
    });
    expect(r).toMatchObject({ via: "drop" });
    expect(got).toEqual(["dragenter", "dragover", "drop"]);
  });
});

describe("helpers behind the new tool arguments", () => {
  it("modMask: names and aliases to the CDP bitmask, unknown names are errors", () => {
    expect(modMask(["shift", "cmd"])).toBe(8 | 4);
    expect(modMask("ctrl+alt")).toBe(2 | 1);
    expect(modMask(undefined)).toBe(0);
    expect(() => modMask(["hyper"])).toThrow(/unknown modifier/);
    expect(() => modMask(5)).toThrow(/list/);
  });

  it("keySequence splits on spaces and keeps a lone space key", () => {
    expect(keySequence("Meta+a Backspace")).toEqual(["Meta+a", "Backspace"]);
    expect(keySequence("Enter")).toEqual(["Enter"]);
    expect(keySequence(" ")).toEqual([" "]);
  });

  it("scriptPlan: top-level await uses REPL mode; a script V8 rejects for its `return` runs again as a function body", () => {
    expect(scriptPlan("document.title")).toEqual({ expression: "document.title", repl: false });
    expect(scriptPlan("const r = await fetch('/x'); r.status")).toMatchObject({ repl: true });
    const body = scriptPlan("if (!document.body) { return null }", true);
    expect(body).toEqual({ expression: "(async()=>{if (!document.body) { return null }\n})()", repl: false });
    expect(isIllegalReturn("SyntaxError: Illegal return statement")).toBe(true);
    expect(isIllegalReturn("TypeError: x is not a function")).toBe(false);
  });

  it("cdpClick sends the modifiers on every mouse event and up to three clicks", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const cdp = {
      send: async (_t: number, m: string, p: Record<string, unknown>) => {
        if (m === "Input.dispatchMouseEvent") sent.push(p);
      },
    };
    await cdpClick(cdp as never, 1, 10, 20, "left", false, 3, 8);
    expect(sent.filter((e) => e.type === "mousePressed").map((e) => e.clickCount)).toEqual([
      1, 2, 3,
    ]);
    expect(sent.every((e) => e.modifiers === 8)).toBe(true);
    sent.length = 0;
    await cdpClick(cdp as never, 1, 10, 20, "right", true);
    expect(sent.filter((e) => e.type === "mousePressed")).toHaveLength(2);
    expect(sent[1]).toMatchObject({ button: "right", buttons: 2, modifiers: 0 });
  });

  it("userRegex and the console / network filters", () => {
    expect(userRegex("fail(ed)?", "pattern")!.test("FAILED")).toBe(true);
    expect(userRegex("", "pattern")).toBeUndefined();
    expect(() => userRegex("(", "pattern")).toThrow(/not a valid regular expression/);
    const log = new TabLog();
    log.addConsole?.({ level: "log", text: "loaded ok" } as never);
    const entry = (id: number, text: string, level = "log"): ConsoleEntry =>
      ({ id, level, text, at: id }) as ConsoleEntry;
    log.console.push(
      entry(1, "loaded ok"),
      entry(2, "request failed: 500", "error"),
      entry(3, "Warning: deprecated", "warn"),
    );
    expect(log.consoleQuery({ pattern: /fail|deprecat/i }).entries.map((e) => e.id)).toEqual([
      2, 3,
    ]);
    expect(
      log.consoleQuery({ pattern: /fail|deprecat/i, level: "error" }).entries.map((e) => e.id),
    ).toEqual([2]);
  });

  it("the recorder keeps the first and last frames, marks clicks, and reports status", async () => {
    let n = 0;
    recorder.capture = async () => ({
      data: `jpeg${n++}`,
      width: 640,
      height: 400,
      vw: 1280,
      vh: 800,
    });
    await recorder.start(7, { max: 3 });
    recorder.noteClick(7, 100.4, 50.6);
    await recorder.snap(7, "browser.click");
    await recorder.snap(7, "browser.type");
    await recorder.snap(7, "browser.scroll");
    expect(recorder.status(7)).toMatchObject({ recording: true, frames: 3, max: 3 });
    expect(recorder.frame(7, 0).tool).toBe("start");
    expect(recorder.frame(7, 2).tool).toBe("scroll");
    expect(recorder.frame(7, 1).click).toBeUndefined(); // the click frame (index 1) was the middle one dropped when full
    expect(recorder.stop(7)).toBe(3);
    expect(recorder.active(7)).toBe(false);
    expect(() => recorder.frame(7, 9)).toThrow(/no frame/);
    recorder.clear(7);
    expect(recorder.status(7)).toEqual({ recording: false, frames: 0 });
  });
});

describe("joinGroup", () => {
  it("makes a new group in the tabs' own window, never the one the user last focused", async () => {
    const group = vi.fn(async () => 9);
    vi.stubGlobal("chrome", {
      tabs: { get: async (id: number) => ({ id, windowId: 4 }), group },
      tabGroups: { query: async () => [], update: async () => ({}) },
    });
    try {
      await joinGroup([20, 21], "Vixi");
      expect(group).toHaveBeenCalledWith({ tabIds: [20, 21], createProperties: { windowId: 4 } });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
