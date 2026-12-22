// @vitest-environment happy-dom
// Which element a name stands for (page/agent.js): the right one, or an answer that says why there is none.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SRC = readFileSync(join(__dirname, "../src/page/agent.js"), "utf8");
type Agent = Record<string, (a?: unknown) => string>;
const call = (fn: string, a: unknown = {}) =>
  JSON.parse((window as unknown as { __vixiAgent: Agent }).__vixiAgent[fn]!(JSON.stringify(a)));
function install(html: string) {
  delete (window as unknown as { __vixiAgent?: unknown }).__vixiAgent;
  document.body.innerHTML = html;
  (0, eval)(SRC);
}
/** The id of the element that a call finds, or the error. */
const find = (a: Record<string, unknown>) => {
  const r = call("resolve", { inner: false, ...a });
  if (r.error) return `${r.error.code}: ${r.error.message}`;
  return call("dom", { ref: r.ref, mode: "attributes" }).properties.id as string;
};

describe("a name", () => {
  it("fits whole words only, in any language", () => {
    install(`<button id="un">Unsubscribe</button><button id="as">Save as…</button>
      <button id="ete">Été 2030</button><button id="ja">保存して閉じる</button><button id="n">Inbox (12)</button>`);
    expect(find({ name: "Subscribe" })).toContain('Closest: e1 button "Unsubscribe"');
    expect(find({ name: "Save" })).toBe("as");
    expect(find({ name: "té" })).toMatch(/^no_element/);
    expect(find({ name: "été" })).toBe("ete");
    expect(find({ name: "保存" })).toBe("ja");
    expect(find({ name: "inbox" })).toBe("n");
  });

  it("is not looked for all over the page while the caller still waits for it", () => {
    install("<button>Unsubscribe</button>");
    expect(find({ name: "Subscribe", quiet: true })).not.toContain("Closest");
  });

  it("of something hidden does not go to what is only called nearly the same", () => {
    install(`<div hidden><button>Delete</button></div><button id="h">Delete history</button>`);
    expect(find({ name: "Delete" })).toMatch(
      /on the page but hidden .*Shown: e\d "Delete history"/,
    );
    install(`<nav hidden><a href="/in">Inbox</a></nav><a id="in" href="/in">Inbox (12)</a>`);
    expect(find({ name: "Inbox" })).toBe("in");
    install(`<div hidden><button>Search</button></div><input id="q" placeholder="Search">`);
    expect(find({ name: "Search" })).toBe("q");
  });

  it("is found in an open shadow root, also as plain words", () => {
    install("<div id='host'></div>");
    const inner = document.getElementById("host")!.attachShadow({ mode: "open" });
    inner.innerHTML = `<button id="b">Go</button><span id="s">Read more</span>`;
    expect([find({ name: "Go" }), find({ name: "Read more" })]).toEqual(["b", "s"]);
    document.getElementById("host")!.setAttribute("aria-hidden", "true");
    expect(find({ name: "Go" })).toContain("on the page but hidden");
  });
});

describe("near", () => {
  const row = (name: string, id: string) =>
    `<tr><td>${name}</td><td>v1 <button id="${id}">Edit</button></td></tr>`;

  it("means the same row, also when only one element has the name", () => {
    install(`<table><tr><th>Server</th><th>Actions</th></tr>${row("Production", "p")}
      <tr><td>Staging</td><td>none</td></tr></table>`);
    expect(find({ name: "Edit", near: "Production" })).toBe("p");
    expect(find({ name: "Edit", near: "Staging" })).toMatch(
      /^no_element: "Edit" is on the page, but not with "Staging": e\d+ in "Production/,
    );
    expect(find({ name: "Edit", near: "Actions" })).toBe("p"); // the header is not another row
    expect(find({ name: "Edit", near: "Nowhere" })).toContain("are not on the page");
  });

  it("means the same card, and a heading over it or the cells beside it are no other card", () => {
    const card = (name: string, more = "") => `<div class="card"><b>${name}</b> ${more}</div>`;
    install(
      `<h2>Servers</h2><div>${card("Production", "<button id='p'>Edit</button>")}${card("Staging")}</div>`,
    );
    expect(find({ name: "Edit", near: "Production" })).toBe("p");
    expect(find({ name: "Edit", near: "Staging" })).toMatch(/^no_element/);
    expect(find({ name: "Edit", near: "Servers" })).toBe("p");
    install(`<ul><li>${row("Contoso", "c").replace(/<\/?t[rd]>/g, " ")}</li><li>Other</li></ul>`);
    expect(find({ name: "Edit", near: "Contoso" })).toBe("c");
  });

  it("knows cards side by side, and rows of which one is marked, from the head and body of one card", () => {
    // happy-dom lays nothing out: what is in a .grid stands side by side, everything else one below the other.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const n = [...(this.parentElement?.children ?? [])].indexOf(this);
      const aside = this.parentElement?.classList.contains("grid");
      const [left, top] = aside ? [n * 100, 0] : [0, n * 30];
      return { left, top, right: left + 90, bottom: top + 20, width: 90, height: 20 } as DOMRect;
    });
    const plan = (name: string, id: string) =>
      `<div class="card"><h3>${name}</h3><p>Good</p><button id="${id}">Buy</button></div>`;
    install(
      `<div class="grid">${plan("Pro", "pro")}${plan("Team", "team")}</div><p>Enterprise: call us</p>`,
    );
    expect(find({ name: "Buy", near: "Team" })).toBe("team");
    install(
      `<div class="grid">${plan("Pro", "pro")}<div class="card"><h3>Enterprise</h3></div></div>`,
    );
    expect(find({ name: "Buy", near: "Enterprise" })).toMatch(/^no_element/);
    install(`<div><div class="row active">Production <button id="p">Delete</button></div>
      <div class="row">Staging</div></div>`);
    expect(find({ name: "Delete", near: "Staging" })).toMatch(/^no_element/);
    install(`<div role="dialog"><div class="p-4">Delete "Alpha"?</div>
      <div class="p-4"><p>This cannot be undone.</p><button id="ok">Confirm</button></div></div>`);
    expect(find({ name: "Confirm", near: "Alpha" })).toBe("ok");
    install(`<article><section><h2>Order #42</h2></section>
      <section><p>Total: $20</p><button id="no">Cancel</button></section></article>`);
    expect(find({ name: "Cancel", near: "Order #42" })).toBe("no");
    vi.restoreAllMocks();
  });

  it("means whole words, also of boxes with no space between them", () => {
    install(`<table>${row("Item 10", "ten")}${row("Item 1 with a long name", "one")}</table>`);
    expect(find({ name: "Edit", near: "Item 1" })).toBe("one");
    install(`<table>${row("Item 10", "ten")}</table>`);
    expect(find({ name: "Edit", near: "Item 1" })).toContain("are not on the page");
    install(`<div><b>Alpha</b><b>Beta</b><button id="b">Edit</button></div>`);
    expect(find({ name: "Edit", near: "Beta" })).toBe("b");
  });

  it("goes by what can be seen, and by what an entry is rather than how it looks", () => {
    install(`<table>${row("Item 10 <i style='display: none'>Item 1</i>", "ten")}</table>`);
    expect(find({ name: "Edit", near: "Item 1" })).toContain("are not on the page");
    const dialog = (look: string) =>
      `<div role="dialog"><div class="${look}">Delete "Alpha"?</div>
       <div class="${look}"><p>This cannot be undone.</p><button id="ok">Confirm</button></div></div>`;
    for (const look of ["p-4 overflow-hidden", "col-12 shadow-sm", "md:order-2 d-flex w-full"]) {
      install(dialog(look));
      expect(find({ name: "Confirm", near: "Alpha" })).toBe("ok");
    }
    install(dialog("p-4 order-item"));
    expect(find({ name: "Confirm", near: "Alpha" })).toMatch(/^no_element/);
  });
});

describe("a list that is open", () => {
  const box = { left: 0, top: 0, right: 90, bottom: 20, x: 0, y: 0, width: 90, height: 20 };
  beforeEach(() => {
    // happy-dom lays nothing out: everything is on the screen, unless it is hidden.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const size = this.closest("[hidden]") ? { width: 0, height: 0 } : {};
      return { ...box, ...size, toJSON: () => ({}) } as DOMRect;
    });
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(
      () => [box] as unknown as DOMRectList,
    );
    return () => vi.restoreAllMocks();
  });
  const option = (opener: string, name = "Canada") =>
    call("resolve", { name, want: "option", opener, scroll: false });
  const refOf = (selector: string) => call("resolve", { selector, scroll: false }).ref as string;
  const elsewhere = `<ul role="tree"><li role="treeitem" id="tree">Canada</li></ul>`;

  it("has the options that it points to, and none while they are still to come", () => {
    install(
      `${elsewhere}<button id="c" aria-controls="box">Land</button><div id="box" role="listbox"></div>`,
    );
    const c = refOf("#c");
    expect(option(c).error.message).toContain("no list is open");
    document.getElementById("box")!.innerHTML = `<div role="option">Canada</div>`;
    expect(option(c).ref).toBe(refOf("#box > div"));
  });

  it("else has what came up when it was opened", () => {
    install(`${elsewhere}<button id="c">Land</button><button id="d">Other</button>`);
    const c = refOf("#c");
    call("will_open", { ref: c });
    expect(option(c).error.code).toBe("no_element");
    document.body.insertAdjacentHTML("beforeend", `<div id="new" role="option">Canada</div>`);
    expect(option(c).ref).toBe(refOf("#new"));
    expect([c, refOf("#d")].map((ref) => call("list_open", { ref }).open)).toEqual([true, false]);
  });

  it("is always open when the options are in the control itself", () => {
    install(
      `${elsewhere}<div id="c" role="listbox" aria-label="Land"><div role="option">Canada</div></div>`,
    );
    expect(call("resolve", { selector: "#c", scroll: false }).open).toBe(true);
    expect(option(refOf("#c")).ref).toBe(refOf("#c > div"));
    expect(call("list_open", { ref: refOf("#c") }).open).toBe(false); // nothing to close
  });

  it("shows what is picked already, however that is written, and not in its label", () => {
    install(`<div><label id="l">Sauces: Mayo, Ketchup</label>
      <div id="c" role="combobox" aria-labelledby="l"><b>Mayo,Pesto</b><b>Blue cheese ×</b></div></div>`);
    const holds = (name: string) => call("holds", { ref: refOf("#c"), name }).holds as boolean;
    expect(["Mayo", "Pesto", "Blue cheese"].map(holds)).toEqual([true, true, true]);
    expect(["Ketchup", "Blue", "Sauces: Mayo"].map(holds)).toEqual([false, false, false]);
  });

  it("is scrolled, and not the page around it", () => {
    install(`<main id="app"><button id="c">Land</button><div id="pop"></div></main>`);
    const app = document.getElementById("app")!;
    const long = (el: Element) => {
      Object.defineProperty(el, "clientHeight", { value: 100 });
      Object.defineProperty(el, "scrollHeight", { value: 900 });
      (el as HTMLElement).style.overflowY = "auto";
    };
    long(app);
    app.scrollTop = 500;
    call("will_open", { ref: refOf("#c") });
    const pop = document.getElementById("pop")!;
    pop.innerHTML = `<div role="option">Canada</div>`;
    expect(call("turn_list", { ref: refOf("#c"), start: true })).toEqual({ moved: false });
    expect(app.scrollTop).toBe(500);
    long(pop);
    expect(call("turn_list", { ref: refOf("#c") })).toEqual({ moved: true });
    expect([app.scrollTop, pop.scrollTop]).toEqual([500, 80]);
  });
});

describe("a press of the button", () => {
  const press = (id: string) => {
    const e = new PointerEvent("pointerdown", { bubbles: true, composed: true });
    Object.defineProperty(e, "isTrusted", { value: true });
    document.getElementById(id)!.dispatchEvent(e);
  };

  it("tells whether it was on the element that it was for", () => {
    install(`<button id="a"><b id="in">Save</b></button><button id="b">Delete</button>`);
    const { ref } = call("resolve", { selector: "#a" });
    call("aim", { ref });
    press("in");
    expect(call("landed")).toEqual({ on: "" });
    call("aim", { ref });
    press("b");
    expect(call("landed")).toEqual({ on: "button#b" });
    press("b"); // not Vixi's
    call("aim", { ref });
    expect(call("landed")).toEqual({ on: "" }); // another document got it: nothing is known
  });
});

describe("what a page holds", () => {
  it("is never said of a secret, whatever is asked", () => {
    install(`<label for="p">Password</label><input id="p" type="password" value="s3cret-1">
      <input id="c" autocomplete="cc-number" placeholder="Card number" value="4242424242424242">
      <input id="t" name="csrf" type="hidden" value="s3cret-2" data-testid="tok">`);
    const said = ["#p", "#c", "#t"].flatMap((selector) => [
      call("hover", { selector }),
      call("hover_info", { selector }),
      call("state", { selector }),
      call("focus", { selector: selector === "#t" ? "#p" : selector }),
      call("dom", { selector, mode: "attributes" }),
      call("dom", { selector }),
    ]);
    said.push(call("find", { query: "tok" }), call("find", { query: "password card number" }));
    expect(JSON.stringify(said)).not.toMatch(/s3cret|4242/);
    // A text area holds its text as the content of the element, also in a slot, or as the only text there is.
    install(`<my-card><textarea name="api_token">s3cret-3</textarea></my-card>`);
    const card = document.querySelector("my-card")!.attachShadow({ mode: "open" });
    card.innerHTML = `<button aria-describedby="x">Copy <slot></slot></button>`;
    const seen = [call("snapshot"), call("text"), call("find", { query: "copy" })];
    expect(JSON.stringify(seen)).toContain("Copy");
    expect(JSON.stringify(seen)).not.toContain("s3cret");
    install('<input id="b" type="submit" value="Send it">');
    expect(call("hover_info", { selector: "#b" }).name).toBe("Send it"); // what a button says is its name
  });

  it("is where it can still be scrolled to, from right to left too", () => {
    install(`<div id="d" dir="rtl" style="direction: rtl; overflow-x: auto">text</div>`);
    vi.spyOn(document.documentElement, "getBoundingClientRect").mockReturnValue({
      width: 800,
    } as DOMRect);
    const d = document.getElementById("d")!;
    Object.defineProperty(d, "clientWidth", { value: 100 });
    Object.defineProperty(d, "scrollWidth", { value: 300 });
    const at = (x: number) => {
      d.scrollLeft = x;
      const { at_left, at_right } = call("scroll", { selector: "#d" });
      return [at_left, at_right];
    };
    expect([at(0), at(-100), at(-200)]).toEqual([
      [false, true],
      [false, false],
      [true, false],
    ]);
  });
});
