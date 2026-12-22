// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const SRC = readFileSync(join(__dirname, "../src/page/agent.js"), "utf8");

type Agent = Record<string, (a?: unknown) => string> & {
  version: string;
  wait: (a: unknown) => Promise<string>;
};
const agent = () => (window as unknown as { __vixiAgent: Agent }).__vixiAgent;
const call = (fn: string, a: unknown = {}) => JSON.parse(agent()[fn]!(JSON.stringify(a)));

function install(html: string) {
  delete (window as unknown as { __vixiAgent?: unknown }).__vixiAgent;
  document.title = "Fixture";
  document.body.innerHTML = html;
  // The file's completion value (what executeScript returns) is the version; eval it the same way.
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
  <header><nav aria-label="Main"><a href="/home">Home</a> <a href="https://example.com/docs">Docs</a></nav></header>
  <main>
    <h1>Sign in</h1>
    <p>Welcome back.   Please   sign in.</p>
    <form id="f">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" placeholder="you@example.com" value="a@b.co">
      <label>Password <input id="pw" name="password" type="password" value="hunter2"></label>
      <label><input type="checkbox" id="remember" checked> Remember me</label>
      <select id="country" name="country" aria-label="Country">
        <option value="us">United States</option><option value="ca" selected>Canada</option>
      </select>
      <textarea id="msg" name="msg" placeholder="Say hi"></textarea>
      <input type="hidden" name="csrf" value="secret">
      <button id="go" type="submit">Sign in</button>
    </form>
    <div hidden><button>Hidden button</button></div>
    <div style="display:none"><a href="/x">Invisible link</a></div>
    <div aria-hidden="true"><button>Aria hidden</button></div>
    <iframe src="https://ads.example/frame" title="Ad"></iframe>
    <img src="/logo.png" alt="Company logo">
  </main>`;

describe("page agent", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("installs once and is idempotent (keeps refs)", () => {
    expect(install("<button>One</button>")).toBe("12");
    const a = agent();
    const s1 = call("snapshot").snapshot as string;
    expect((0, eval)(SRC)).toBe("12");
    expect(agent()).toBe(a);
    expect(call("snapshot").snapshot).toBe(s1);
  });

  it("masks card, one-time-code and token fields in snapshots, and secret data-* in dom attributes", () => {
    install(`
      <label>Card <input autocomplete="cc-number" value="4242424242424242"></label>
      <label>Code <input autocomplete="one-time-code" value="123456"></label>
      <label>Key <input name="api_key" value="sk-live-abc"></label>
      <label>City <input name="city" value="Montreal"></label>
      <button id="b" data-csrf-token="t0k3n" data-step="2">Go</button>`);
    const s = call("snapshot").snapshot as string;
    for (const secret of ["4242424242424242", "123456", "sk-live-abc"]) expect(s).not.toContain(secret);
    expect(s).toContain('value="Montreal"');
    const dom = call("dom", { selector: "#b", mode: "attributes" });
    expect(dom.properties.dataset).toEqual({ csrfToken: "[hidden]", step: "2" });
    expect(JSON.stringify(dom)).not.toContain("t0k3n");
    install(`<input id="sec" autocomplete="section-pay cc-number" value="4111111111111111">
      <textarea id="key" name="api_key">sk-live-xyz</textarea>`);
    expect(call("snapshot").snapshot as string).not.toContain("4111111111111111");
    for (const mode of ["inner_text", "text_content"])
      expect(JSON.stringify(call("dom", { selector: "#key", mode }))).not.toContain("sk-live-xyz");
    install(`
      <label>Card <input autocomplete="cc-number" value="4242424242424242"></label>
      <label>Code <input autocomplete="one-time-code" value="123456"></label>`);
    for (const sel of ['[autocomplete="cc-number"]', '[autocomplete="one-time-code"]']) {
      const field = JSON.stringify(call("dom", { selector: sel, mode: "attributes" }));
      expect(field).not.toMatch(/4242424242424242|123456/);
    }
  });

  it("snapshots an indented outline with refs, labels, values and masked passwords", () => {
    install(FORM);
    const r = call("snapshot");
    const s = r.snapshot as string;
    expect(r.title).toBe("Fixture");
    expect(r.truncated).toBe(false);
    expect(s).toContain('- navigation "Main"');
    expect(s).toMatch(/ {2}- link "Home" \[ref=e\d+\] -> \/home/);
    expect(s).toContain('- heading "Sign in" [level=1]');
    expect(s).toContain("- text: Welcome back. Please sign in.");
    expect(s).toMatch(
      /- textbox "Email" \[ref=e\d+\] type=email name=email value="a@b.co" placeholder="you@example.com"/,
    );
    expect(s).toMatch(/- textbox "Password" \[ref=e\d+\] type=password name=password value="••••"/);
    expect(s).not.toContain("hunter2");
    expect(s).toMatch(/- checkbox "Remember me" \[ref=e\d+\] checked/);
    expect(s).toMatch(
      /- combobox "Country" \[ref=e\d+\] name=country options=\["United States"\(us\), "Canada"\(ca\)\*\]/,
    );
    expect(s).toMatch(/- textbox \[ref=e\d+\] name=msg placeholder="Say hi" multiline/);
    expect(s).toMatch(/- button "Sign in" \[ref=e\d+\]/);
    expect(s).toMatch(
      /- iframe "Ad" src=https:\/\/ads\.example\/frame \[ref=e\d+\] \(contents not included\)/,
    );
    expect(s).toContain('- img "Company logo"');
    expect(s).not.toContain("csrf");
    expect(s).not.toContain("Hidden button");
    expect(s).not.toContain("Invisible link");
    expect(s).not.toContain("Aria hidden");
    // landmarks indent their children
    expect(
      s
        .split("\n")
        .find((l) => l.includes('heading "Sign in"'))!
        .startsWith("  "),
    ).toBe(true);
  });

  it("keeps the same ref for the same element across snapshots", () => {
    install(FORM);
    const a = call("snapshot").snapshot as string;
    document.getElementById("f")!.insertAdjacentHTML("afterbegin", "<button>New</button>");
    const b = call("snapshot").snapshot as string;
    expect(refFor(b, '"Sign in" [ref')).toBe(refFor(a, '"Sign in" [ref'));
    expect(refFor(b, '"New"')).not.toBe(refFor(a, '"Sign in" [ref'));
  });

  it("includes open shadow roots and slotted content", () => {
    install('<my-card><span slot="title">Slotted title</span></my-card><div id="host"></div>');
    const host = document.getElementById("host")!;
    const sr = host.attachShadow({ mode: "open" });
    sr.innerHTML = '<p>Inside shadow</p><button id="sb">Shadow button</button>';
    const card = document.querySelector("my-card")!;
    card.attachShadow({ mode: "open" }).innerHTML =
      '<h2><slot name="title"></slot></h2><a href="/more">More</a>';
    const s = call("snapshot").snapshot as string;
    expect(s).toContain("- text: Inside shadow");
    expect(s).toMatch(/- button "Shadow button" \[ref=e\d+\]/);
    expect(s).toContain('- heading "Slotted title" [level=2]');
    expect(s).toMatch(/- link "More" \[ref=e\d+\] -> \/more/);
    // a ref inside a shadow root resolves for clicks
    let clicked = 0;
    sr.getElementById("sb")!.addEventListener("click", () => clicked++);
    expect(call("click", { ref: refFor(s, "Shadow button") })).toMatchObject({ clicked: true });
    expect(clicked).toBe(1);
    // selectors pierce open shadow roots
    expect(call("check", { selector: "#sb" })).toEqual({ found: true });
  });

  it("truncates at max_chars and says so", () => {
    install(
      Array.from({ length: 200 }, (_, i) => `<p>Paragraph number ${i} with some words.</p>`).join(
        "",
      ),
    );
    const r = call("snapshot", { max_chars: 500 });
    expect(r.truncated).toBe(true);
    expect((r.snapshot as string).length).toBeLessThan(600);
    expect(r.snapshot).toMatch(/truncated/);
  });

  it("clicks by ref and by selector with mouse events", () => {
    install('<button id="b">Press</button><div id="out"></div>');
    const events: string[] = [];
    const b = document.getElementById("b")!;
    for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
      b.addEventListener(t, () => events.push(t));
    const ref = refFor(call("snapshot").snapshot, '"Press"');
    expect(call("click", { ref })).toEqual({ clicked: true, tag: "button" });
    expect(events).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
    expect(call("click", { selector: "#b" })).toMatchObject({ clicked: true });
    expect(events.filter((e) => e === "click")).toHaveLength(2);
  });

  it("returns no_element for stale or unknown refs, invalid for bad selectors", () => {
    install('<button id="b">Gone soon</button>');
    const ref = refFor(call("snapshot").snapshot, "Gone soon");
    document.getElementById("b")!.remove();
    expect(call("click", { ref })).toEqual({
      error: { code: "no_element", message: expect.stringContaining("take a new snapshot") },
    });
    expect(call("click", { ref: "e999" }).error.code).toBe("no_element");
    expect(call("click", { selector: "#nope" }).error.code).toBe("no_element");
    expect(call("click", { selector: "[[[" }).error.code).toBe("invalid");
  });

  it("types into inputs (clear by default), fires input/change, and can submit", () => {
    install('<form id="f"><input id="q" name="q" value="old"><button>Go</button></form>');
    const q = document.getElementById("q") as HTMLInputElement;
    const seen: string[] = [];
    q.addEventListener("input", () => seen.push(`input:${q.value}`));
    q.addEventListener("change", () => seen.push("change"));
    let submitted = 0;
    document.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted++;
    });
    const ref = refFor(call("snapshot").snapshot, "name=q");
    expect(call("type", { ref, text: "hello" })).toEqual({ typed: true });
    expect(q.value).toBe("hello");
    expect(seen).toEqual(["input:", "input:hello", "change"]);
    expect(call("type", { ref, text: " world", clear: false })).toEqual({ typed: true });
    expect(q.value).toBe("hello world");
    call("type", { ref, text: "x", submit: true });
    expect(submitted).toBe(1);
    // focused element when no ref is given
    q.focus();
    call("type", { text: "focused" });
    expect(q.value).toBe("focused");
  });

  it("focus with clear empties the field for trusted typing", () => {
    install('<input id="q" value="abc">');
    expect(call("focus", { selector: "#q", clear: true })).toEqual({
      focused: true,
      tag: "input",
      editable: true,
    });
    expect((document.getElementById("q") as HTMLInputElement).value).toBe("");
    expect(document.activeElement?.id).toBe("q");
  });

  it("selects options by value or label", () => {
    install(
      '<select id="s"><option value="a">Apple</option><option value="b">Banana</option></select>',
    );
    const s = document.getElementById("s") as HTMLSelectElement;
    let changes = 0;
    s.addEventListener("change", () => changes++);
    expect(call("select", { selector: "#s", value: "b" })).toEqual({ selected: "b" });
    expect(s.value).toBe("b");
    expect(call("select", { selector: "#s", label: "apple" })).toEqual({ selected: "a" });
    expect(changes).toBe(2);
    expect(call("select", { selector: "#s", label: "Cherry" }).error.code).toBe("no_element");
  });

  it("presses keys synthetically", () => {
    install('<form id="f"><input id="q" value="ab"></form>');
    const q = document.getElementById("q") as HTMLInputElement;
    const keys: string[] = [];
    q.addEventListener("keydown", (e) =>
      keys.push(`${(e as KeyboardEvent).key}${(e as KeyboardEvent).metaKey ? "+meta" : ""}`),
    );
    let submitted = 0;
    document.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted++;
    });
    q.focus();
    q.setSelectionRange(2, 2);
    call("press", { key: "Backspace" });
    expect(q.value).toBe("a");
    call("press", { key: "Enter" });
    expect(submitted).toBe(1);
    call("press", { key: "Meta+a" });
    expect(keys).toEqual(["Backspace", "Enter", "a+meta"]);
  });

  it("scrolls and reports position", () => {
    install('<div style="height:5000px">tall</div>');
    const r = call("scroll", { direction: "down" });
    expect(r).toHaveProperty("scroll_y");
    expect(r).toHaveProperty("scroll_height");
    expect(call("scroll", { direction: "sideways" }).error.code).toBe("invalid");
  });

  it("extracts readable text without scripts and styles", () => {
    install(
      "<h1>Title</h1><script>var x = 1</script><style>p{}</style><p>Body   text</p><div hidden>secret</div>",
    );
    const r = call("text");
    expect(r.text).toContain("Title");
    expect(r.text).toContain("Body text");
    expect(r.text).not.toContain("var x");
    expect(r.text).not.toContain("secret");
    expect(call("text", { max_chars: 3 })).toMatchObject({ text: "Tit", truncated: true });
  });

  it("checks and waits for text or selectors", async () => {
    install("<p>Loading…</p>");
    expect(call("check", { text: "done" })).toEqual({ found: false });
    setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<p id="ok">All done</p>'), 150);
    const r = JSON.parse(
      await agent().wait(JSON.stringify({ text: "all done", timeout_ms: 2000 })),
    );
    expect(r.found).toBe(true);
    expect(r.waited_ms).toBeGreaterThanOrEqual(100);
    const miss = JSON.parse(await agent().wait({ selector: "#never", timeout_ms: 150 }));
    expect(miss.found).toBe(false);
  });

  it("works with object arguments and no arguments (Safari do JavaScript style)", () => {
    install("<a href='/a'>A</a>");
    expect(JSON.parse(agent().info!())).toMatchObject({ title: "Fixture" });
    expect(JSON.parse(agent().snapshot!({ max_chars: 1000 })).snapshot).toContain('link "A"');
  });

  it("resolve returns an element center", () => {
    install('<button id="b">Here</button>');
    const r = call("resolve", { selector: "#b" });
    expect(r).toMatchObject({ tag: "button" });
    expect(typeof r.x).toBe("number");
    expect(typeof r.y).toBe("number");
  });

  it("resolve names the element for the AI cursor's label and never leaks a value (password and secret-looking fields)", () => {
    install(`
      <button id="b">  Sign   in </button>
      <label for="em">Email</label><input id="em" type="email" value="me@private.example">
      <label>Password <input id="pw" type="password" value="hunter2"></label>
      <input id="cc" name="card_number" aria-label="Card number" value="4242424242424242">
      <input id="ph" placeholder="Search the docs" value="my query">
      <input id="sub" type="submit" value="Send it">
      <a id="l" href="/x"><img alt="Home logo" src="/l.png"></a>`);
    expect(call("resolve", { selector: "#b" })).toMatchObject({ name: "Sign in", secret: "" });
    expect(call("resolve", { selector: "#em" })).toMatchObject({ name: "Email", secret: "" });
    expect(call("resolve", { selector: "#pw" })).toMatchObject({
      name: "Password",
      secret: "password",
    });
    expect(call("resolve", { selector: "#cc" })).toMatchObject({ name: "", secret: "hidden" });
    expect(call("resolve", { selector: "#ph" })).toMatchObject({ name: "Search the docs" });
    expect(call("resolve", { selector: "#sub" })).toMatchObject({ name: "Send it" });
    expect(call("resolve", { selector: "#l" })).toMatchObject({ name: "Home logo" });
    const all = JSON.stringify(
      ["#b", "#em", "#pw", "#cc", "#ph", "#sub", "#l"].map((x) => call("resolve", { selector: x })),
    );
    for (const v of ["hunter2", "4242424242424242", "me@private.example", "my query"])
      expect(all).not.toContain(v);
  });

  it("snapshots and reads one section only (ref or selector)", () => {
    install(
      '<nav><a href="/n">Nav link</a></nav><section id="pricing"><h2>Pricing</h2><p>Plans from $5.</p><button id="buy">Buy now</button></section>',
    );
    const r = call("snapshot", { selector: "#pricing" });
    const s = r.snapshot as string;
    expect(s).toContain("- section <section> [ref=");
    expect(s).toContain('- heading "Pricing"');
    expect(s).toMatch(/- button "Buy now" \[ref=e\d+\]/);
    expect(s).not.toContain("Nav link");
    const ref = refFor(s, "section <section>");
    const t = call("text", { ref });
    expect(t.text).toContain("Plans from $5.");
    expect(t.text).not.toContain("Nav link");
    // paging a long text
    install(`<div id="d">${"abcdefghij".repeat(50)}</div>`);
    const p1 = call("text", { selector: "#d", max_chars: 100 });
    expect(p1).toMatchObject({ truncated: true, next_offset: 100, total_chars: 500 });
    const p2 = call("text", { selector: "#d", max_chars: 100, offset: p1.next_offset });
    expect((p2.text as string).length).toBe(100);
    expect(call("snapshot", { selector: "#nope" }).error.code).toBe("no_element");
  });

  it("at: names what is under a point (a click by coordinates reports what it hit)", () => {
    install(`<button id="go" aria-label="Go now">Go</button>`);
    const el = document.getElementById("go")!;
    const real = document.elementFromPoint;
    document.elementFromPoint = () => el;
    try {
      expect(call("at", { x: 5, y: 5 })).toEqual({ hit: 'button#go "Go now"' });
    } finally {
      document.elementFromPoint = real;
    }
  });

  it("dom: outer/inner html, text, attributes, box and path; secrets are masked", () => {
    install(
      '<div id="box" class="card big" data-x="1"><span>Hi</span><input id="pw" type="password" value="hunter2"><input type="hidden" name="csrf" value="abc"><input id="t" value="plain"></div>',
    );
    const o = call("dom", { selector: "#box" });
    expect(o).toMatchObject({ mode: "outer_html", tag: "div", matches: 1, truncated: false });
    expect(o.html).toContain('<div id="box" class="card big" data-x="1">');
    expect(o.html).toContain("<span>Hi</span>");
    expect(o.html).not.toContain("hunter2");
    expect(o.html).not.toContain('value="abc"');
    expect(o.html).toContain('value="plain"');
    expect(o.selector_hint).toBe("div#box");
    expect(call("dom", { selector: "#box", mode: "inner_html" }).html).toMatch(/^<span>Hi<\/span>/);
    expect(call("dom", { selector: "#box", mode: "inner_text" }).text).toContain("Hi");
    const at = call("dom", { selector: "#box", mode: "attributes" });
    expect(at.attributes).toMatchObject({ id: "box", class: "card big", "data-x": "1" });
    expect(at.properties).toMatchObject({
      id: "box",
      classes: ["card", "big"],
      dataset: { x: "1" },
    });
    const pw = call("dom", { selector: "#pw", mode: "attributes" });
    expect(pw.attributes.value).toBe("[hidden]");
    expect(call("dom", { selector: "#box", mode: "box" }).rect).toBeTruthy();
    expect(call("dom", { selector: "#t", mode: "path" }).path.at(-1)).toBe("input#t");
    expect(call("dom", { selector: "#box", mode: "nope" }).error.code).toBe("invalid");
    const cut = call("dom", { selector: "#box", max_chars: 20 });
    expect(cut).toMatchObject({ truncated: true, next_offset: 20 });
    expect(
      call("dom", { selector: "#box", max_chars: 20, offset: 20 }).html.length,
    ).toBeGreaterThan(0);
    const src = call("dom", { mode: "source", max_chars: 40 });
    expect(src.html.length).toBe(40);
    expect(src.total_chars).toBeGreaterThan(40);
    install("<p>one</p><p>two</p><p>three</p>");
    expect(call("dom", { selector: "p" }).matches).toBe(3);
  });

  it("dom: computed style for chosen properties", () => {
    install('<div id="s" style="color: rgb(255, 0, 0); display: block">x</div>');
    const r = call("dom", {
      selector: "#s",
      mode: "computed_style",
      properties: ["color", "display"],
    });
    expect(r.styles).toEqual({ color: "rgb(255, 0, 0)", display: "block" });
  });

  it("lists a palette of titled tool boxes as clickable, but not a lone titled box", () => {
    install(`<div class="tools"><div class="tool" title="Fill With Color"><span></span></div>
      <div class="tool" title="Pick Color"><span></span></div><div class="tool" title="Magnifier"><span></span></div></div>
      <div class="note" title="Just a tooltip">Hello</div>`);
    const s = call("snapshot", { interactiveOnly: true }).snapshot as string;
    expect(refFor(s, "Fill With Color")).toMatch(/^e\d+$/);
    expect(s).not.toContain("Just a tooltip");
  });

  it("hover fires the pointer-over events on the element and its ancestors and reads title / tooltip", () => {
    install(
      '<ul id="menu" title="Menu title"><li id="item" aria-describedby="tip">Products</li></ul><div id="tip" role="tooltip">Browse everything</div>',
    );
    const seen: string[] = [];
    for (const t of ["pointerover", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
      document.getElementById("item")!.addEventListener(t, () => seen.push(t));
    }
    let menuEnter = 0;
    document.getElementById("menu")!.addEventListener("mouseenter", () => menuEnter++);
    const r = call("hover", { selector: "#item" });
    expect(r).toMatchObject({
      hovered: true,
      tag: "li",
      title: "Menu title",
      tooltip: "Browse everything",
    });
    expect(seen).toEqual(["mouseenter", "pointerover", "mouseover", "pointermove", "mousemove"]);
    expect(menuEnter).toBe(1);
    expect(call("hover_info", { selector: "#item" }).tooltip).toBe("Browse everything");
    expect(call("hover", { selector: "#item", synthetic: false })).toMatchObject({ hovered: true });
  });

  it("find prefers an open menu's split item over a match nobody can see", () => {
    const real = Element.prototype.getBoundingClientRect;
    // A laid-out page where only [data-zero] has no size (happy-dom lays nothing out).
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const w = this.closest("[data-zero]") ? 0 : 100;
      return { x: 10, y: 10, left: 10, top: 10, width: w, height: w ? 20 : 0, right: 10 + w, bottom: w ? 30 : 10 } as DOMRect;
    };
    try {
      install(`<div data-zero><span>Count Numbers</span></div>
        <div role="menu"><div role="menuitem">N<span>u</span>mber</div><div role="menuitem">Text</div></div>`);
      const r = call("find", { text: "Number" });
      expect(r.matches[0].text).toBe("Number");
      expect(r.matches[0].rect.width).toBe(100);
    } finally {
      Element.prototype.getBoundingClientRect = real;
    }
  });

  it("a snapshot scoped to an iframe gives the frame line the extension expands", () => {
    install(`<p>x</p><iframe title="Share" src="about:blank"></iframe>`);
    const ref = refFor(call("snapshot").snapshot as string, "iframe");
    const r = call("snapshot", { ref });
    expect(r.snapshot).toMatch(/^- iframe "Share" .*\(contents not included\)$/);
    expect(r.iframes).toBe(1);
  });

  it("find matches a menu item whose shortcut letter is its own element", () => {
    install(`<div role="menu"><div role="menuitem" id="m">C<span class="u">h</span>art</div><div role="menuitem">Image</div></div>`);
    const r = call("find", { text: "Chart" });
    expect(r.count).toBe(1);
    expect(r.matches[0].text).toBe("Chart");
    expect(r.matches[0].tag).toBe("div");
  });

  it("find locates text with context and refs, counts all matches, and can select the first", () => {
    install(
      "<p>Alpha beta gamma</p><p>another Beta here</p><div hidden>beta hidden</div><script>var beta = 1</script>",
    );
    const r = call("find", { text: "beta" });
    expect(r.count).toBe(2);
    expect(r.matches[0]).toMatchObject({ text: "beta", tag: "p" });
    expect(r.matches[0].context).toContain("Alpha beta gamma");
    expect(call("find", { text: "beta", case_sensitive: true }).count).toBe(1);
    expect(call("find", { text: "beta", limit: 1 })).toMatchObject({ count: 2, shown: 1 });
    expect(call("find", { text: "beta", select: true }).selected).toBe(true);
    expect(call("dom", { mode: "selection" }).text).toBe("beta");
    expect(call("find", { text: "zzz" }).count).toBe(0);
    expect(call("find", {}).error.code).toBe("invalid");
  });

  it("storage lists keys, hides secret-looking values, and cookie values are never returned", () => {
    install("<p>x</p>");
    localStorage.clear();
    localStorage.setItem("theme", "dark");
    localStorage.setItem("auth_token", "super-secret");
    localStorage.setItem("blob", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig");
    sessionStorage.setItem("cart", "3 items");
    const l = call("storage", { kind: "local" });
    expect(l.count).toBe(3);
    const byKey = Object.fromEntries(
      (l.entries as Array<{ key: string; value: string }>).map((e) => [e.key, e.value]),
    );
    expect(byKey).toEqual({ theme: "dark", auth_token: "[hidden]", blob: "[hidden]" });
    expect(call("storage", { kind: "session" }).entries[0]).toMatchObject({
      key: "cart",
      value: "3 items",
    });
    expect(call("storage", { kind: "local", keys: ["theme"] }).entries).toHaveLength(1);
    document.cookie = "sid=abc123; path=/";
    const c = call("storage", { kind: "cookies" });
    expect(JSON.stringify(c)).not.toContain("abc123");
    expect(c.entries.some((e: { name: string }) => e.name === "sid")).toBe(true);
  });

  it("upload sets files on an input (inline and chunked) and fires input/change", () => {
    install('<input id="f" type="file" multiple><div id="drop">Drop here</div>');
    const f = document.getElementById("f") as HTMLInputElement;
    const events: string[] = [];
    f.addEventListener("input", () => events.push("input"));
    f.addEventListener("change", () => events.push("change"));
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const r = call("upload", {
      selector: "#f",
      files: [{ name: "a.txt", mime: "text/plain", data_b64: b64("hello") }],
    });
    expect(r).toMatchObject({
      via: "input",
      uploaded: [{ name: "a.txt", size: 5, type: "text/plain" }],
    });
    expect(f.files!.length).toBe(1);
    expect(events).toEqual(["input", "change"]);
    // chunked
    expect(
      call("put_file", {
        id: "u1",
        name: "b.bin",
        mime: "application/octet-stream",
        index: 0,
        total: 2,
        data_b64: b64("abc"),
      }),
    ).toMatchObject({ complete: false });
    expect(call("put_file", { id: "u1", index: 1, total: 2, data_b64: b64("def") })).toMatchObject({
      complete: true,
    });
    const r2 = call("upload", { selector: "#f", files: [{ id: "u1" }] });
    expect(r2.uploaded[0]).toMatchObject({ name: "b.bin", size: 6 });
    expect(call("upload", { selector: "#f", files: [] }).error.code).toBe("invalid");
    // a drop zone without an input gets the drop events
    let dropped = 0;
    document.getElementById("drop")!.addEventListener("drop", (e) => {
      dropped++;
      void e;
    });
    expect(
      call("upload", { selector: "#drop", files: [{ name: "z.txt", data_b64: b64("z") }] }),
    ).toMatchObject({ via: "drop" });
    expect(dropped).toBe(1);
  });

  it("hides secrets in outer_html: labelled fields, cc- sections, data-token attributes and csrf meta", () => {
    install(`
      <form id="f">
        <label for="c">Card number</label><input id="c" value="4111111111111111">
        <input aria-label="One-time code" value="654321">
        <input placeholder="API key" value="sk-abc">
        <input autocomplete="section-pay cc-number" value="5555444433332222">
        <input aria-label="Author" placeholder="Passport holder" value="Ada">
        <div data-token="tok-SECRET" data-api-key="key-SECRET" data-step="2"></div>
      </form>`);
    const meta = document.createElement("meta");
    meta.name = "csrf-token";
    meta.content = "csrf-SECRET";
    document.head.appendChild(meta);
    const html = call("dom", { selector: "#f", mode: "outer_html" }).html as string;
    for (const secret of ["4111111111111111", "654321", "sk-abc", "5555444433332222", "SECRET"])
      expect(html).not.toContain(secret);
    expect(html).toContain('value="Ada"');
    expect(html).toContain('data-step="2"');
    expect(call("snapshot").snapshot).not.toMatch(/4111|654321|sk-abc/);
    expect(JSON.stringify(call("dom", { mode: "source", max_chars: 200000 }))).not.toContain("csrf-SECRET");
    meta.remove();
  });

  it("clips a long link at a parameter boundary, never inside a token, and counts iframes it shows", () => {
    install(
      `<a href="/dl?file=a.pdf&blob=${"x".repeat(300)}">Download</a><iframe src="https://child.example/x"></iframe>`,
    );
    const r = call("snapshot");
    expect(r.snapshot).toContain("-> /dl?file=a.pdf…");
    expect(r.snapshot).not.toContain("xxx");
    expect(r.iframes).toBe(1);
  });

  it("frames answers a key only to its own parent window", () => {
    install("<p>x</p>");
    const got: unknown[] = [];
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { __vixi: 1, t: "ping", nonce: "n" },
        source: { postMessage: (m: unknown) => got.push(m) } as unknown as Window,
      }),
    );
    expect(got).toEqual([]);
  });

  it("frees an uploaded file's chunks when the upload fails", () => {
    install('<input id="f" type="file">');
    const b64 = Buffer.from("abc").toString("base64");
    call("put_file", { id: "u9", name: "a.bin", index: 0, total: 1, data_b64: b64 });
    expect(call("upload", { selector: "#missing", files: [{ id: "u9" }] }).error.code).toBe("no_element");
    expect(call("upload", { selector: "#f", files: [{ id: "u9" }] }).error.code).toBe("invalid");
  });

  it("activity reports trusted user input outside busy windows only", () => {
    install('<input id="q">');
    const q = document.getElementById("q")!;
    expect(call("activity")).toMatchObject({ changed: false, count: 0 });
    // happy-dom events are untrusted (isTrusted false): they are the agent's own, so nothing is counted
    q.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(call("activity").changed).toBe(false);
    expect(call("busy", { ms: 500 })).toEqual({ ok: true });
  });

  it("scroll with a container ref moves that container and reports its position", () => {
    install('<div id="pane" style="overflow:auto;height:100px">x</div>');
    const pane = document.getElementById("pane")!;
    Object.defineProperty(pane, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(pane, "clientHeight", { value: 100, configurable: true });
    const r = call("scroll", { selector: "#pane", dy: 300 });
    expect(r).toHaveProperty("scroll_y");
    expect(r).toHaveProperty("scroll_x");
    expect(r).toHaveProperty("at_bottom");
    expect(call("scroll", { selector: "#pane", direction: "sideways" }).error.code).toBe("invalid");
  });

  it("frames lists iframes with refs for the extension's frame handshake", async () => {
    install('<iframe id="fr" src="https://child.example/x" title="Child"></iframe>');
    const r = JSON.parse(await agent().frames!({ wait_ms: 30 }));
    expect(r.children).toHaveLength(1);
    expect(r.children[0]).toMatchObject({
      src: "https://child.example/x",
      title: "Child",
      key: null,
    });
    expect(typeof r.key).toBe("string");
    expect(call("info")).toMatchObject({ top: true });
  });
});
