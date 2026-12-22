/*
 * Vixi page agent. PLAIN JS, no imports, no build step.
 *
 * Injected with chrome.scripting.executeScript({files:["page/agent.js"]}) into the extension's ISOLATED world, then
 * called with executeScript({func}) in the same world.
 *
 * Installing is idempotent: running the file again keeps the existing agent (and its refs) unless the
 * version differs. The file's completion value is the version string.
 *
 * API: every entry point takes ONE argument, a JSON string (or a plain object), and returns a JSON STRING
 * synchronously, except `wait`, which returns a Promise of a JSON string. Failures never throw; they
 * return `{"error":{"code","message"}}` with the codes of docs/PROTOCOL.md (`no_element`, `invalid`, `timeout`).
 *
 *   window.__vixiAgent.version                      -> "6"
 *   info()                                            -> {url, title, ready_state}
 *   snapshot({max_chars=20000})                       -> {url, title, snapshot, truncated}
 *       Indented outline: landmarks, headings, links (-> href), buttons, inputs (type/name/value/placeholder,
 *       password values masked as ••••), selects with options, checkbox/radio state, iframes (noted, not
 *       expanded), images with alt, condensed visible text. Each actionable line carries `[ref=eN]`; a ref
 *       stays the same for the same element for the life of the page. Open shadow roots are included;
 *       hidden / aria-hidden subtrees are skipped.
 *   text({max_chars=40000})                           -> {url, title, text, truncated}
 *   resolve({ref|selector, scroll=true})              -> {x, y, width, height, tag, in_viewport, covered, name, secret}
 *       Element center in viewport CSS px (after scrolling it into view) for trusted (CDP) clicks.
 *   focus({ref|selector, clear=false})                -> {focused:true, tag, editable}
 *       Focuses the element (default: the focused element); `clear` empties it; caret goes to the end.
 *   click({ref|selector | x,y, button="left", double=false})  -> {clicked:true, tag}   (synthetic events)
 *   type({ref|selector, text, clear=true, submit=false})      -> {typed:true}         (synthetic input)
 *   press({key})                                      -> {pressed:true}               (synthetic keys, e.g. "Enter", "Meta+a")
 *   select({ref|selector, value|label})               -> {selected:<value>}
 *   scroll({direction:"down"|"up"|"top"|"bottom" | dy, ref})  -> {scroll_y, scroll_height}
 *   check({text|selector})                            -> {found:bool}
 *   wait({text|selector|ms, timeout_ms=10000})        -> Promise -> {found:bool, waited_ms}
 *       (Safari / synchronous callers: poll `check` instead.)
 *
 * Version 2 adds (all the same calling convention):
 *   snapshot / text accept {ref|selector} to read one section; text accepts {offset}; snapshot lists scrollable
 *       regions (`- scrollable ... [ref=eN]`) and gives every iframe a ref.
 *   dom({ref|selector, mode, max_chars, offset, properties, limit})  -> outer_html | inner_html | inner_text |
 *       attributes | computed_style | box | path | selection | source of an element (password / hidden values masked).
 *   hover({ref|selector|x,y, synthetic}) / hover_info({ref|selector}) -> pointer-over events + title / tooltip text.
 *   scroll({ref|selector, direction|dy|dx|to}) scrolls THAT container and returns its position (scroll_x/y, sizes, at_end).
 *   find({text, case_sensitive, limit, select}) -> matches with context, ref, rect (optionally selects the first).
 *   storage({kind: local|session|cookies, keys, limit})  -> entries (secret-looking values hidden; cookie names only).
 *   drag({from:{ref|selector|x,y}, to:{...}|dx,dy, steps}), put_file({id,...}) + upload({ref|selector, files|file_ids}).
 *   frames() -> Promise -> {key, url, children:[{key, ref, x, y, width, height, src, name}]}: the handshake the
 *       Chrome extension uses to give iframe contents refs (`f<frameId>:e12`). Only runs when asked.
 *   busy({ms}) marks the next ms as "the agent is driving"; activity({reset}) reports trusted user input outside
 *       those windows (so a tool result can say "the user changed the page; re-read it").
 *
 * Version 4 adds:
 *   snapshot({filter:"interactive", depth})  only lines with a ref / nothing nested deeper than depth.
 *   text({main:true})                         the article / main block (+ the page's h1) instead of the whole page.
 *   click({clicks:1|2|3, modifiers:["shift","ctrl","alt","cmd"]}), press({key:"Meta+a Backspace", repeat:n}).
 *   scroll({x, y, direction, amount})         the pane under a viewport point; amount = wheel ticks of 100 px.
 *       wheel_events:true (Safari) dispatches a WheelEvent first; a page that preventDefaults it is not scrolled (wheel_handled).
 *   find({query:"search box"})                elements ranked by name / role / placeholder / id / href (no model): refs.
 *   form_input({ref|selector, value})         select (value / label, a list for multi-select), checkbox / radio / switch
 *       (true / false, or a radio group's value), text, number, date ..., range, color, contenteditable.
 *   upload({x, y, files})                     a drop target by coordinates.
 */
(function () {
  "use strict";
  var VERSION = "12";
  var root = typeof window !== "undefined" ? window : globalThis;
  if (root.__vixiAgent && root.__vixiAgent.version === VERSION) return VERSION;
  // A previous version (a tab that was open before an update) hands over: its listeners go, its refs are gone.
  if (root.__vixiAgentCleanup) {
    try {
      root.__vixiAgentCleanup();
    } catch (e) {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------ refs
  var refToEl = new Map(); // "e12" -> WeakRef(Element) (or Element where WeakRef is missing)
  var elToRef = new WeakMap(); // Element -> "e12"
  var nextRef = 1;
  var HAS_WEAKREF = typeof WeakRef === "function";

  function refOf(el) {
    var r = elToRef.get(el);
    if (r) return r;
    r = "e" + nextRef++;
    elToRef.set(el, r);
    refToEl.set(r, HAS_WEAKREF ? new WeakRef(el) : el);
    return r;
  }

  function byRef(ref) {
    var h = refToEl.get(String(ref));
    if (!h) return null;
    var el = HAS_WEAKREF ? h.deref() : h;
    if (!el || !el.isConnected) {
      refToEl.delete(String(ref));
      return null;
    }
    return el;
  }

  // ------------------------------------------------------------------ helpers
  function parseArgs(a) {
    if (a == null || a === "") return {};
    if (typeof a === "string") {
      try {
        var v = JSON.parse(a);
        return v && typeof v === "object" ? v : {};
      } catch (e) {
        return {};
      }
    }
    return typeof a === "object" ? a : {};
  }

  function Fail(code, message) {
    this.code = code;
    this.message = message;
  }

  function out(v) {
    try {
      return JSON.stringify(v);
    } catch (e) {
      return JSON.stringify({ error: { code: "invalid", message: "result is not serialisable" } });
    }
  }

  function api(fn) {
    return function (a) {
      try {
        return out(fn(parseArgs(a)));
      } catch (e) {
        if (e instanceof Fail) return out({ error: { code: e.code, message: e.message } });
        return out({ error: { code: "invalid", message: String((e && e.message) || e) } });
      }
    };
  }

  function squash(s) {
    return String(s == null ? "" : s)
      .replace(/\s+/g, " ")
      .trim();
  }

  function clip(s, n) {
    s = squash(s);
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }

  /** A URL clipped at a parameter boundary: a cut never leaves part of a token for the redactor to miss. */
  function clipUrl(s, n) {
    s = squash(s);
    if (s.length <= n) return s;
    var head = s.slice(0, n - 1);
    var cut = Math.max(head.lastIndexOf("&"), head.lastIndexOf("?"), head.lastIndexOf("#"));
    return (/[?#]/.test(head) && cut > 0 ? head.slice(0, cut) : head) + "…";
  }

  function q(s) {
    return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }

  function tagOf(el) {
    return (el.localName || el.tagName || "").toLowerCase();
  }

  var layoutChecked = false;
  var hasLayout = false;
  function layoutAvailable() {
    if (!layoutChecked) {
      layoutChecked = true;
      try {
        var b = document.documentElement.getBoundingClientRect();
        var bb = document.body ? document.body.getBoundingClientRect() : b;
        hasLayout = b.width > 0 || b.height > 0 || bb.width > 0 || bb.height > 0;
      } catch (e) {
        hasLayout = false;
      }
    }
    return hasLayout;
  }

  function styleOf(el) {
    try {
      return (el.ownerDocument.defaultView || root).getComputedStyle(el);
    } catch (e) {
      return null;
    }
  }

  /** True when the element (and so its subtree) is not rendered or hidden from assistive tech. */
  function isHidden(el, st) {
    if (el.hasAttribute("hidden")) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.getAttribute("inert") != null) return true;
    if (!st) return false;
    if (st.display === "none") return true;
    if (st.visibility === "hidden" || st.visibility === "collapse") return true;
    if (st.contentVisibility === "hidden") return true;
    return false;
  }

  function zeroSize(el) {
    if (!layoutAvailable()) return false;
    var r = el.getBoundingClientRect();
    return r.width === 0 && r.height === 0;
  }

  function deepActive() {
    var a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function deepQuery(selector) {
    var el;
    try {
      el = document.querySelector(selector);
    } catch (e) {
      throw new Fail("invalid", "bad selector: " + selector);
    }
    if (el) return el;
    // Search open shadow roots too.
    var stack = [document];
    var guard = 0;
    while (stack.length && guard++ < 50000) {
      var r = stack.pop();
      var all = r.querySelectorAll("*");
      for (var i = 0; i < all.length; i++) {
        var sr = all[i].shadowRoot;
        if (sr) {
          var hit = sr.querySelector(selector);
          if (hit) return hit;
          stack.push(sr);
        }
      }
    }
    return null;
  }

  /** Element for {ref} or {selector}; with `allowFocused`, falls back to the focused element. */
  function target(a, allowFocused) {
    if (a.ref != null && a.ref !== "") {
      var el = byRef(a.ref);
      if (!el)
        throw new Fail("no_element", "no element with ref " + a.ref + " (take a new snapshot)");
      return el;
    }
    if (a.selector) {
      var s = deepQuery(String(a.selector));
      if (!s) throw new Fail("no_element", "no element matches " + a.selector);
      return s;
    }
    if (allowFocused) {
      var f = deepActive();
      if (f && f !== document.body && f !== document.documentElement) return f;
      throw new Fail("no_element", "no element is focused; pass ref or selector");
    }
    throw new Fail("invalid", "pass ref or selector");
  }

  function textOfIds(el, ids) {
    var rootNode = el.getRootNode ? el.getRootNode() : document;
    var parts = [];
    String(ids)
      .split(/\s+/)
      .forEach(function (id) {
        if (!id) return;
        var n = rootNode.getElementById ? rootNode.getElementById(id) : document.getElementById(id);
        if (n) parts.push(n.textContent || "");
      });
    return squash(parts.join(" "));
  }

  function labelText(label, control) {
    // A label's text without the text/values of controls nested in it.
    var s = "";
    var walk = function (n) {
      for (var c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) s += c.nodeValue;
        else if (c.nodeType === 1) {
          var t = tagOf(c);
          if (
            c === control ||
            t === "input" ||
            t === "select" ||
            t === "textarea" ||
            t === "script" ||
            t === "style"
          )
            continue;
          walk(c);
        }
      }
    };
    walk(label);
    return squash(s);
  }

  function controlLabel(el) {
    var v = el.getAttribute("aria-label");
    if (v && squash(v)) return squash(v);
    v = el.getAttribute("aria-labelledby");
    if (v) {
      var t = textOfIds(el, v);
      if (t) return t;
    }
    var labs = el.labels;
    if (labs && labs.length) {
      var parts = [];
      for (var i = 0; i < labs.length; i++) parts.push(labelText(labs[i], el));
      var lt = squash(parts.join(" "));
      if (lt) return lt;
    }
    var id = el.getAttribute("id");
    if (id && el.getRootNode) {
      var rn = el.getRootNode();
      try {
        var l2 =
          rn.querySelector && rn.querySelector('label[for="' + id.replace(/"/g, '\\"') + '"]');
        if (l2) {
          var t2 = labelText(l2, el);
          if (t2) return t2;
        }
      } catch (e) {
        /* odd id */
      }
    }
    var wrap = el.closest ? el.closest("label") : null;
    if (wrap) {
      var t3 = labelText(wrap, el);
      if (t3) return t3;
    }
    v = el.getAttribute("title");
    if (v && squash(v)) return squash(v);
    return "";
  }

  function contentName(el) {
    var v = el.getAttribute("aria-label");
    if (v && squash(v)) return squash(v);
    v = el.getAttribute("aria-labelledby");
    if (v) {
      var t = textOfIds(el, v);
      if (t) return t;
    }
    var s = "";
    var walk = function (n) {
      if (s.length > 200) return;
      for (var c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) s += " " + c.nodeValue;
        else if (c.nodeType === 1) {
          var tg = tagOf(c);
          if (tg === "script" || tg === "style" || tg === "template") continue;
          if (c.getAttribute("aria-hidden") === "true") continue;
          if (tg === "slot" && c.assignedNodes) {
            var an = c.assignedNodes({ flatten: true });
            if (an.length) {
              for (var k = 0; k < an.length; k++) {
                if (an[k].nodeType === 3) s += " " + an[k].nodeValue;
                else if (an[k].nodeType === 1) walk(an[k]);
              }
              continue;
            }
          }
          if (tg === "img") s += " " + (c.getAttribute("alt") || "");
          else if (tg === "svg")
            s +=
              " " +
              (c.getAttribute("aria-label") || (c.querySelector("title") || {}).textContent || "");
          else walk(c.shadowRoot || c);
        }
      }
    };
    walk(el.shadowRoot || el);
    s = squash(s);
    if (s) return s;
    v = el.getAttribute("title");
    if (v) return squash(v);
    if (tagOf(el) === "input") return squash(el.value || el.getAttribute("value") || "");
    return "";
  }

  // ------------------------------------------------------------------ roles
  var TEXT_INPUTS = {
    text: 1,
    email: 1,
    search: 1,
    tel: 1,
    url: 1,
    number: 1,
    password: 1,
    date: 1,
    "datetime-local": 1,
    month: 1,
    week: 1,
    time: 1,
    color: 1,
    "": 1,
  };
  var BUTTON_INPUTS = { button: 1, submit: 1, reset: 1, image: 1 };
  var ACTION_ROLES = {
    button: 1,
    link: 1,
    checkbox: 1,
    radio: 1,
    switch: 1,
    tab: 1,
    menuitem: 1,
    menuitemcheckbox: 1,
    menuitemradio: 1,
    option: 1,
    combobox: 1,
    textbox: 1,
    searchbox: 1,
    slider: 1,
    spinbutton: 1,
    treeitem: 1,
    listbox: 1,
  };
  var LANDMARKS = {
    nav: "navigation",
    main: "main",
    aside: "complementary",
    form: "form",
    dialog: "dialog",
    search: "search",
  };
  var LANDMARK_ROLES = {
    navigation: 1,
    main: 1,
    banner: 1,
    contentinfo: 1,
    complementary: 1,
    form: 1,
    search: 1,
    region: 1,
    dialog: 1,
    alertdialog: 1,
    alert: 1,
    tablist: 1,
    menu: 1,
    menubar: 1,
    toolbar: 1,
    tabpanel: 1,
    grid: 1,
    table: 1,
    list: 0,
  };
  var INLINE = {
    span: 1,
    b: 1,
    i: 1,
    em: 1,
    strong: 1,
    small: 1,
    code: 1,
    abbr: 1,
    mark: 1,
    sup: 1,
    sub: 1,
    u: 1,
    s: 1,
    time: 1,
    q: 1,
    cite: 1,
    kbd: 1,
    var: 1,
    samp: 1,
    font: 1,
    bdi: 1,
    bdo: 1,
    data: 1,
    wbr: 1,
    del: 1,
    ins: 1,
    label: 1,
    big: 1,
    tt: 1,
  };
  var SKIP = {
    script: 1,
    style: 1,
    noscript: 1,
    template: 1,
    head: 1,
    meta: 1,
    link: 1,
    title: 1,
    base: 1,
  };

  function isEditable(el) {
    var ce = el.getAttribute && el.getAttribute("contenteditable");
    return ce === "" || ce === "true" || ce === "plaintext-only";
  }

  /** {role, kind} for an element; kind: "action" | "landmark" | "heading" | "img" | "frame" | null. */
  function classify(el, st) {
    var t = tagOf(el);
    var role = (el.getAttribute("role") || "").trim().split(/\s+/)[0];
    if (role === "presentation" || role === "none") role = "";
    if (t === "a" && el.hasAttribute("href"))
      return { role: role && ACTION_ROLES[role] ? role : "link", kind: "action" };
    if (t === "area" && el.hasAttribute("href")) return { role: "link", kind: "action" };
    if (t === "button")
      return { role: role && ACTION_ROLES[role] ? role : "button", kind: "action" };
    if (t === "input") {
      var ty = (el.getAttribute("type") || "text").toLowerCase();
      if (ty === "hidden") return null;
      if (BUTTON_INPUTS[ty]) return { role: "button", kind: "action" };
      if (ty === "checkbox")
        return { role: role === "switch" ? "switch" : "checkbox", kind: "action" };
      if (ty === "radio") return { role: "radio", kind: "action" };
      if (ty === "range") return { role: "slider", kind: "action" };
      if (ty === "file") return { role: "file", kind: "action" };
      return { role: ty === "search" ? "searchbox" : "textbox", kind: "action" };
    }
    if (t === "textarea") return { role: "textbox", kind: "action" };
    if (t === "select") return { role: el.multiple ? "listbox" : "combobox", kind: "action" };
    if (t === "summary") return { role: "button", kind: "action" };
    if (role && ACTION_ROLES[role]) return { role: role, kind: "action" };
    if (isEditable(el)) return { role: "textbox", kind: "action" };
    if (/^h[1-6]$/.test(t) || role === "heading") return { role: "heading", kind: "heading" };
    if (t === "iframe" || t === "frame") return { role: "iframe", kind: "frame" };
    if (t === "img" || role === "img") {
      if (t === "img" && !squash(el.getAttribute("alt")) && !el.getAttribute("aria-label"))
        return null;
      return { role: "img", kind: "img" };
    }
    if (role && LANDMARK_ROLES[role]) return { role: role, kind: "landmark" };
    if (LANDMARKS[t]) return { role: LANDMARKS[t], kind: "landmark" };
    if (t === "header" && !el.closest("article,section,main,aside,nav"))
      return { role: "banner", kind: "landmark" };
    if (t === "footer" && !el.closest("article,section,main,aside,nav"))
      return { role: "contentinfo", kind: "landmark" };
    if (t === "section" && (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby")))
      return { role: "region", kind: "landmark" };
    if (t === "table") return { role: "table", kind: "landmark" };
    // Generic clickables: inline handlers, focusable via tabindex, or a pointer cursor that starts here.
    var tabindex = el.getAttribute("tabindex");
    if (
      el.hasAttribute("onclick") ||
      (tabindex != null && Number(tabindex) >= 0 && t !== "body" && t !== "html")
    ) {
      return { role: "clickable", kind: "action" };
    }
    if (st && st.cursor === "pointer" && t !== "body" && t !== "html") {
      var p = el.parentElement;
      var ps = p ? styleOf(p) : null;
      if (!ps || ps.cursor !== "pointer") return { role: "clickable", kind: "action", soft: true };
    }
    // Tool palettes (paint apps, editors) are rows of titled boxes with no role and a default cursor.
    if (el.hasAttribute("title") && el.getAttribute("class") && el.childElementCount <= 3 && likeSiblings(el) >= 2)
      return { role: "clickable", kind: "action", soft: true };
    return null;
  }

  function likeSiblings(el) {
    var n = 0;
    var p = el.parentElement;
    if (!p || p.childElementCount > 200) return 0;
    for (var c = p.firstElementChild; c && n < 2; c = c.nextElementSibling)
      if (c !== el && c.getAttribute("class") === el.getAttribute("class") && c.hasAttribute("title")) n++;
    return n;
  }

  function describeAction(el, role) {
    var t = tagOf(el);
    var bits = [];
    var name = "";
    if (role === "link") {
      name = contentName(el);
      var href = el.getAttribute("href") || "";
      if (href && !/^javascript:/i.test(href)) bits.push("-> " + clipUrl(href, 200));
    } else if (t === "input" || t === "textarea" || t === "select") {
      name = controlLabel(el);
      var ty = t === "input" ? (el.getAttribute("type") || "text").toLowerCase() : t;
      if (role === "button") {
        name = name || squash(el.value || el.getAttribute("value") || el.getAttribute("alt") || ty);
      } else {
        if (t === "input" && ty !== "text" && ty !== "checkbox" && ty !== "radio")
          bits.push("type=" + ty);
        if (el.getAttribute("name")) bits.push("name=" + clip(el.getAttribute("name"), 60));
        if (role === "checkbox" || role === "radio" || role === "switch") {
          bits.push(el.checked ? "checked" : "unchecked");
        } else if (t === "select") {
          var opts = [];
          for (var i = 0; i < el.options.length && i < 25; i++) {
            var o = el.options[i];
            var lab = clip(o.label || o.text, 60);
            opts.push(
              q(lab) +
                (o.value !== lab ? "(" + clip(o.value, 40) + ")" : "") +
                (o.selected ? "*" : ""),
            );
          }
          if (el.options.length > 25) opts.push("… " + (el.options.length - 25) + " more");
          bits.push("options=[" + opts.join(", ") + "]");
        } else if (ty === "file") {
          if (el.files && el.files.length) bits.push("files=" + el.files.length);
        } else {
          var val = el.value == null ? "" : String(el.value);
          // Card numbers, one-time codes and token fields are masked like passwords (secretKind).
          if (secretKind(el)) {
            if (val) bits.push('value="••••"');
          } else if (val) bits.push("value=" + q(clip(val, 120)));
          var ph = el.getAttribute("placeholder");
          if (ph) bits.push("placeholder=" + q(clip(ph, 80)));
          if (t === "textarea") bits.push("multiline");
        }
      }
    } else if (role === "textbox" && isEditable(el)) {
      name = controlLabel(el);
      var tx = clip(el.innerText != null ? el.innerText : el.textContent, 120);
      if (tx) bits.push("value=" + q(tx));
      bits.push("editable");
    } else {
      name = contentName(el);
      var ac = el.getAttribute("aria-checked");
      if (ac) bits.push(ac === "true" ? "checked" : ac === "mixed" ? "mixed" : "unchecked");
      var ap = el.getAttribute("aria-pressed");
      if (ap) bits.push(ap === "true" ? "pressed" : "not pressed");
      var as = el.getAttribute("aria-selected");
      if (as === "true") bits.push("selected");
      var ae = el.getAttribute("aria-expanded");
      if (ae) bits.push(ae === "true" ? "expanded" : "collapsed");
      if (t === "summary" && el.parentElement && tagOf(el.parentElement) === "details") {
        bits.push(el.parentElement.open ? "expanded" : "collapsed");
      }
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") bits.push("disabled");
    if (el.required) bits.push("required");
    if (el.readOnly) bits.push("readonly");
    return { name: clip(name, 100), bits: bits };
  }

  // ------------------------------------------------------------------ snapshot
  function Snap(maxChars) {
    this.lines = [];
    this.iframes = 0;
    this.len = 0;
    this.max = maxChars;
    this.full = false;
    this.text = "";
    this.textDepth = 0;
    this.cap = null; // absolute length limit while inside a scrollable region (a long list must not eat the whole outline)
    this.cut = false;
    this.interactive = false; // v4: only lines that carry a [ref=...]
    this.maxDepth = null; // v4: nothing nested deeper than this
  }
  Snap.prototype.push = function (depth, s) {
    if (this.full) return;
    if (this.maxDepth != null && depth > this.maxDepth) return;
    if (this.interactive && s.indexOf("[ref=") < 0) return;
    var line = new Array(depth + 1).join("  ") + s;
    if (this.cap != null && this.len + line.length + 1 > this.cap) {
      this.cut = true;
      return;
    }
    if (this.len + line.length + 1 > this.max) {
      var room = this.max - this.len - 1;
      if (room > 20) this.lines.push(line.slice(0, room));
      this.full = true;
      return;
    }
    this.lines.push(line);
    this.len += line.length + 1;
  };
  Snap.prototype.addText = function (depth, s) {
    if (!this.text) this.textDepth = depth;
    this.text += s;
  };
  Snap.prototype.flush = function () {
    var t = squash(this.text);
    this.text = "";
    if (!t) return;
    this.push(this.textDepth, "- text: " + clip(t, 600));
  };

  function childrenOf(el) {
    // Rendered children: the open shadow root when there is one (slots pull in light children), else childNodes.
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (tagOf(el) === "slot" && el.assignedNodes) {
      var an = el.assignedNodes({ flatten: true });
      if (an.length) return an;
    }
    return el.childNodes;
  }

  /** A <label> tied to a control: its text already names that control, so the outline skips it. */
  function labelsControl(el) {
    if (tagOf(el) !== "label") return false;
    try {
      if (el.control) return true;
      var f = el.getAttribute("for");
      if (
        f &&
        el.getRootNode &&
        el.getRootNode().getElementById &&
        el.getRootNode().getElementById(f)
      )
        return true;
      return !!el.querySelector("input:not([type=hidden]),select,textarea");
    } catch (e) {
      return false;
    }
  }

  function walk(snap, parent, depth, pointerCtx, noText) {
    var kids = childrenOf(parent);
    for (var i = 0; i < kids.length; i++) {
      if (snap.full) return;
      if (snap.cap != null && snap.len >= snap.cap) {
        snap.cut = true;
        return;
      }
      var n = kids[i];
      if (n.nodeType === 3) {
        if (noText) continue;
        if (n.nodeValue && /\S/.test(n.nodeValue)) snap.addText(depth, n.nodeValue);
        else if (n.nodeValue) snap.addText(depth, " ");
        continue;
      }
      if (n.nodeType !== 1) continue;
      var t = tagOf(n);
      if (SKIP[t]) continue;
      if (t === "br") {
        snap.addText(depth, " ");
        continue;
      }
      var st = styleOf(n);
      if (isHidden(n, st)) continue;
      if (t === "svg" && !n.getAttribute("aria-label") && n.getAttribute("role") !== "img")
        continue;
      var c = classify(n, st);
      if (!c && scrollBox(n, st)) {
        // A pane that scrolls on its own (chat list, side panel, table body): say so, with a ref to scroll it.
        snap.flush();
        snap.push(
          depth,
          "- scrollable" +
            (n.getAttribute("aria-label") ? " " + q(clip(n.getAttribute("aria-label"), 60)) : "") +
            " [ref=" +
            refOf(n) +
            "] " +
            scrollInfo(n),
        );
        var prevCap = snap.cap;
        var prevCut = snap.cut;
        var regionCap = snap.len + 2500;
        snap.cap = prevCap != null ? Math.min(prevCap, regionCap) : regionCap;
        snap.cut = false;
        walk(snap, n, depth + 1, pointerCtx || (st && st.cursor === "pointer"), noText);
        snap.flush();
        var cutHere = snap.cut;
        snap.cap = prevCap;
        snap.cut = prevCut;
        if (cutHere)
          snap.push(
            depth + 1,
            "- … more content in this scrollable region is not shown (scroll it with its ref and read again, or use chrome_read (kind text or dom) with its ref)",
          );
        continue;
      }
      if (c && c.soft && pointerCtx) c = null; // inside an element that already has a pointer cursor
      if (!c) {
        var quiet = noText || labelsControl(n);
        if (
          INLINE[t] ||
          (st &&
            /^inline/.test(st.display) &&
            st.display !== "inline-block" &&
            st.display !== "inline-flex" &&
            st.display !== "inline-grid")
        ) {
          walk(snap, n, depth, pointerCtx || (st && st.cursor === "pointer"), quiet);
        } else {
          snap.flush();
          walk(snap, n, depth, pointerCtx || (st && st.cursor === "pointer"), quiet);
          snap.flush();
        }
        continue;
      }
      if (c.kind === "action") {
        if (
          zeroSize(n) &&
          c.role !== "checkbox" &&
          c.role !== "radio" &&
          c.role !== "switch" &&
          c.role !== "file"
        ) {
          // Not painted; its children may still be (e.g. a 0x0 wrapper); walk them as plain content.
          walk(snap, n, depth, pointerCtx);
          continue;
        }
        snap.flush();
        var d = describeAction(n, c.role);
        if (c.role === "clickable" && !d.name) {
          // Unnamed generic clickable: describe its children instead, still tagging it.
          snap.push(depth, "- clickable [ref=" + refOf(n) + "]");
          walk(snap, n, depth + 1, true);
          snap.flush();
          continue;
        }
        snap.push(
          depth,
          "- " +
            c.role +
            (d.name ? " " + q(d.name) : "") +
            " [ref=" +
            refOf(n) +
            "]" +
            (d.bits.length ? " " + d.bits.join(" ") : ""),
        );
        if (n.getAttribute("role") === "option" || n.getAttribute("role") === "menuitem") continue;
        // Descend into composite widgets only for nested actionables (e.g. a link inside a [role=button] card).
        if (
          t !== "input" &&
          t !== "select" &&
          t !== "textarea" &&
          t !== "a" &&
          t !== "button" &&
          t !== "summary" &&
          !isEditable(n)
        ) {
          var sub = new Snap(Infinity);
          walkActionsOnly(sub, n, depth + 1);
          for (var k = 0; k < sub.lines.length; k++) snap.push(0, sub.lines[k]);
        }
        continue;
      }
      snap.flush();
      if (c.kind === "heading") {
        var lvl = /^h([1-6])$/.exec(t);
        var al = n.getAttribute("aria-level");
        snap.push(
          depth,
          "- heading " +
            q(clip(contentName(n), 160)) +
            " [level=" +
            (lvl ? lvl[1] : al || "2") +
            "]",
        );
        walkActionsOnly(snap, n, depth + 1);
      } else if (c.kind === "img") {
        var alt = n.getAttribute("aria-label") || n.getAttribute("alt") || "";
        if (squash(alt)) snap.push(depth, "- img " + q(clip(alt, 120)));
      } else if (c.kind === "frame") {
        pushFrame(snap, depth, n);
      } else {
        var label =
          n.getAttribute("aria-label") ||
          (n.getAttribute("aria-labelledby")
            ? textOfIds(n, n.getAttribute("aria-labelledby"))
            : "");
        snap.push(
          depth,
          "- " +
            c.role +
            (label ? " " + q(clip(label, 80)) : "") +
            (scrollBox(n, st) ? " [ref=" + refOf(n) + "] scrollable " + scrollInfo(n) : ""),
        );
        walk(snap, n, depth + 1, pointerCtx);
        snap.flush();
      }
    }
  }

  function walkActionsOnly(snap, parent, depth) {
    var kids = childrenOf(parent);
    for (var i = 0; i < kids.length; i++) {
      var n = kids[i];
      if (n.nodeType !== 1) continue;
      var t = tagOf(n);
      if (SKIP[t]) continue;
      var st = styleOf(n);
      if (isHidden(n, st)) continue;
      var c = classify(n, st);
      if (c && c.kind === "action" && !c.soft) {
        var d = describeAction(n, c.role);
        snap.push(
          depth,
          "- " +
            c.role +
            (d.name ? " " + q(d.name) : "") +
            " [ref=" +
            refOf(n) +
            "]" +
            (d.bits.length ? " " + d.bits.join(" ") : ""),
        );
      } else walkActionsOnly(snap, n, depth);
    }
  }

  /** An iframe's line; the extension replaces "(contents not included)" with the frame's own outline. */
  function pushFrame(snap, depth, n) {
    snap.iframes++;
    var src = n.getAttribute("src") || "";
    snap.push(
      depth,
      "- iframe" +
        (n.getAttribute("title") ? " " + q(clip(n.getAttribute("title"), 80)) : "") +
        (src ? " src=" + clipUrl(src, 160) : "") +
        " [ref=" +
        refOf(n) +
        "] (contents not included)",
    );
  }

  function snapshot(a) {
    var max = Number(a.max_chars) > 0 ? Math.floor(Number(a.max_chars)) : 20000;
    layoutChecked = false;
    var snap = new Snap(max);
    snap.interactive =
      a.filter === "interactive" || a.interactive === true || a.interactiveOnly === true;
    if (a.depth != null && a.depth !== "" && Number(a.depth) >= 0)
      snap.maxDepth = Math.floor(Number(a.depth));
    var scoped = (a.ref != null && a.ref !== "") || !!a.selector;
    var body = document.body || document.documentElement;
    if (scoped) {
      // One section of the page: the element itself (when it is actionable) and everything inside it.
      var sc = target(a, false);
      var scs = styleOf(sc);
      var cl = classify(sc, scs);
      if (cl && cl.kind === "frame") {
        pushFrame(snap, 0, sc);
      } else if (cl && cl.kind === "action") {
        var d0 = describeAction(sc, cl.role);
        snap.push(
          0,
          "- " +
            cl.role +
            (d0.name ? " " + q(d0.name) : "") +
            " [ref=" +
            refOf(sc) +
            "]" +
            (d0.bits.length ? " " + d0.bits.join(" ") : ""),
        );
        walkActionsOnly(snap, sc, 1);
      } else {
        snap.push(
          0,
          "- section <" +
            tagOf(sc) +
            "> [ref=" +
            refOf(sc) +
            "]" +
            (scrollBox(sc, scs) ? " scrollable " + scrollInfo(sc) : ""),
        );
        walk(snap, sc, 1, false);
      }
    } else if (body) walk(snap, body, 0, false);
    snap.flush();
    var s = snap.lines.join("\n");
    if (snap.full)
      s +=
        "\n… (truncated: pass a larger max_chars, scope it with ref or selector, or scroll / use chrome_read kind=text)";
    return {
      url: location.href,
      title: document.title,
      snapshot: s,
      truncated: snap.full,
      iframes: snap.iframes,
    };
  }

  // ------------------------------------------------------------------ text
  /** Whether to read iframes too: the light DOM answers without scanning every node for shadow roots. */
  function frameCount() {
    var n =
      document.getElementsByTagName("iframe").length + document.getElementsByTagName("frame").length;
    return n || deepAll("iframe,frame").length;
  }

  function pageText() {
    var b = document.body;
    if (!b) return document.documentElement ? document.documentElement.textContent || "" : "";
    var t = layoutAvailable() && typeof b.innerText === "string" ? b.innerText : null;
    if (t == null || (!t.trim() && b.textContent.trim())) {
      // No layout (or innerText unsupported): collect text manually, dropping scripts/styles/hidden.
      var parts = [];
      var rec = function (n) {
        for (var c = n.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 3) parts.push(c.nodeValue);
          else if (c.nodeType === 1) {
            if (SKIP[tagOf(c)] || isHidden(c, styleOf(c))) continue;
            var block = !INLINE[tagOf(c)];
            if (block) parts.push("\n");
            rec(c.shadowRoot || c);
            if (block) parts.push("\n");
          }
        }
      };
      rec(b);
      t = parts.join("");
    }
    return t
      .replace(/[ \t ]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  /** The element holding the page's main reading content (article / main / the biggest content block), or null. */
  function mainEl() {
    var best = null;
    var bestLen = 0;
    var list = [];
    try {
      list = deepAll(
        "article,main,[role=main],#main,#content,#main-content,.main-content,.post-content,.article-body,.article-content,.entry-content,.post,.content",
      );
    } catch (e) {
      list = [];
    }
    for (var i = 0; i < list.length && i < 400; i++) {
      var e = list[i];
      if (isHidden(e, styleOf(e))) continue;
      var len = (e.innerText != null ? e.innerText : e.textContent || "").length;
      // The widest container that is still a content block wins over a nested one; a page-sized wrapper (nearly all of the body) does not count.
      if (len > bestLen) {
        best = e;
        bestLen = len;
      }
    }
    if (!best || bestLen < 200) return null;
    var bodyLen = ((document.body && (document.body.innerText || document.body.textContent)) || "")
      .length;
    if (bodyLen && bestLen >= bodyLen * 0.98 && tagOf(best) !== "main" && tagOf(best) !== "article")
      return null;
    return best;
  }

  function text(a) {
    var max = Number(a.max_chars) > 0 ? Math.floor(Number(a.max_chars)) : 40000;
    var off = Number(a.offset) > 0 ? Math.floor(Number(a.offset)) : 0;
    var t;
    var mainTag = null;
    if ((a.ref != null && a.ref !== "") || a.selector) t = elementText(target(a, false));
    else if (a.main) {
      var m = mainEl();
      if (m) {
        mainTag = tagOf(m);
        t = elementText(m);
        var h1 = !/^h1/i.test(t) && document.querySelector("h1");
        var hb = h1 && !m.contains(h1) ? squash(h1.textContent) : "";
        if (hb) t = hb + "\n\n" + t;
      } else t = pageText();
    } else t = pageText();
    var total = t.length;
    if (off) t = t.slice(off);
    var truncated = t.length > max;
    var r = {
      url: location.href,
      title: document.title,
      text: truncated ? t.slice(0, max) : t,
      truncated: truncated,
      total_chars: total,
      iframes: frameCount(),
    };
    if (truncated) r.next_offset = off + max;
    if (a.main) r.main = mainTag || "page";
    return r;
  }

  // ------------------------------------------------------------------ geometry
  function scrollIntoViewIfNeeded(el) {
    if (!layoutAvailable()) return;
    var r = el.getBoundingClientRect();
    var vw = root.innerWidth || document.documentElement.clientWidth;
    var vh = root.innerHeight || document.documentElement.clientHeight;
    if (r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw) return;
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch (e) {
      el.scrollIntoView();
    }
  }

  function centerOf(el) {
    var r = el.getBoundingClientRect();
    var vw = root.innerWidth || document.documentElement.clientWidth;
    var vh = root.innerHeight || document.documentElement.clientHeight;
    var l = Math.max(r.left, 0);
    var t = Math.max(r.top, 0);
    var rr = Math.min(r.right, vw);
    var b = Math.min(r.bottom, vh);
    var inView = rr > l && b > t;
    var x = inView ? (l + rr) / 2 : r.left + r.width / 2;
    var y = inView ? (t + b) / 2 : r.top + r.height / 2;
    return {
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      width: r.width,
      height: r.height,
      in_viewport: inView,
    };
  }

  function deepElementFromPoint(x, y) {
    var el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      var inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function contains(a, b) {
    // a contains b, across shadow boundaries.
    while (b) {
      if (a === b) return true;
      b = b.parentNode || (b.host ? b.host : null);
    }
    return false;
  }

  function resolve(a) {
    var el = target(a, false);
    if (a.scroll !== false) scrollIntoViewIfNeeded(el);
    var c = centerOf(el);
    var covered = null;
    if (layoutAvailable() && c.in_viewport) {
      var top = deepElementFromPoint(c.x, c.y);
      if (
        top &&
        !contains(el, top) &&
        !contains(top, el) &&
        !labels(top, el) &&
        !top.hasAttribute("data-vixi-overlay")
      )
        covered = coverName(top);
    }
    var secret = secretKind(el);
    return {
      x: c.x,
      y: c.y,
      width: c.width,
      height: c.height,
      tag: tagOf(el),
      in_viewport: c.in_viewport,
      covered: covered,
      // For the AI cursor's label (never a value): the element's accessible name, and "password" / "hidden" for fields whose name stays out of it.
      name: secret === "hidden" ? "" : cursorName(el),
      secret: secret,
    };
  }

  /** `top` is (inside) a <label> for the control `el`: clicking it reaches el. */
  function labels(top, el) {
    for (var n = top; n && n.nodeType === 1; n = n.parentElement) {
      if (tagOf(n) === "label") return n.control === el || contains(n, el);
    }
    // A styled checkbox or radio: the input sits under its own drawn box, a sibling in a small wrapper.
    var p = el.parentElement;
    return (
      tagOf(el) === "input" &&
      /^(checkbox|radio)$/i.test(el.type || "") &&
      !!p &&
      p.childElementCount <= 4 &&
      contains(p, top)
    );
  }

  /** `div role="dialog" "Cookie settings"`: what sits on top of a click target. */
  function coverName(el) {
    var role = el.getAttribute("role") || "";
    var nm = "";
    try {
      nm = clip(cursorName(el), 60);
    } catch (e) {
      nm = "";
    }
    return (
      tagOf(el) +
      (el.id ? "#" + el.id : "") +
      (role ? ' role="' + role + '"' : "") +
      (nm ? " " + JSON.stringify(nm) : "")
    );
  }

  /** "password" for a password field, "hidden" for other secret-looking fields (card, one-time code, token ...), else "". */
  function secretKind(el) {
    var t = tagOf(el);
    if (t !== "input" && t !== "textarea") return "";
    var ty = (el.getAttribute("type") || "text").toLowerCase();
    var ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (ty === "password" || /current-password|new-password/.test(ac)) return "password";
    var nm = (el.getAttribute("name") || "") + " " + (el.getAttribute("id") || "");
    if (ty === "hidden" || /(^|\s)cc-|one-time-code/.test(ac) || SECRET_KEY.test(nm)) return "hidden";
    // React, Stripe and 2FA fields often have only a label, an aria-label or a placeholder.
    if (SECRET_LABEL.test(controlLabel(el) + " " + (el.getAttribute("placeholder") || "")))
      return "hidden";
    return "";
  }

  /** A short human name for the cursor label: label / aria-label / visible text / placeholder, never a typed value. */
  function cursorName(el) {
    var t = tagOf(el);
    var nm = "";
    try {
      if (t === "input" || t === "textarea" || t === "select") {
        var ty = t === "input" ? (el.getAttribute("type") || "text").toLowerCase() : t;
        nm = controlLabel(el);
        if (!nm && BUTTON_INPUTS[ty])
          nm = squash(el.value || el.getAttribute("value") || el.getAttribute("alt") || "");
        if (!nm) nm = squash(el.getAttribute("placeholder") || "");
      } else if (isEditable(el)) {
        nm =
          controlLabel(el) ||
          squash(el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "");
      } else {
        nm = contentName(el);
      }
    } catch (e) {
      /* no name: the label says what, not which */
    }
    return clip(nm, 80);
  }

  // ------------------------------------------------------------------ input (synthetic)
  function nativeSetValue(el, value) {
    var proto =
      tagOf(el) === "textarea"
        ? HTMLTextAreaElement.prototype
        : tagOf(el) === "select"
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  function fire(el, type, init) {
    var ev;
    init = init || {};
    init.bubbles = init.bubbles !== false;
    init.cancelable = init.cancelable !== false;
    init.composed = true;
    if (/^(pointer)/.test(type) && typeof PointerEvent === "function")
      ev = new PointerEvent(type, init);
    else if (/^(mouse|click|dblclick|auxclick|contextmenu)/.test(type))
      ev = new MouseEvent(type, init);
    else if (/^key/.test(type)) ev = new KeyboardEvent(type, init);
    else if (type === "input" || type === "beforeinput") {
      try {
        ev = new InputEvent(type, init);
      } catch (e) {
        ev = new Event(type, init);
      }
    } else if (type === "focus" || type === "blur" || type === "focusin" || type === "focusout")
      ev = new FocusEvent(type, init);
    else ev = new Event(type, init);
    return el.dispatchEvent(ev);
  }

  function isTextControl(el) {
    var t = tagOf(el);
    if (t === "textarea") return true;
    if (t !== "input") return false;
    var ty = (el.getAttribute("type") || "text").toLowerCase();
    return !!TEXT_INPUTS[ty];
  }

  function focusEl(el) {
    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      try {
        el.focus();
      } catch (e2) {
        /* not focusable */
      }
    }
  }

  function caretToEnd(el) {
    try {
      if (isTextControl(el) && typeof el.setSelectionRange === "function") {
        var n = String(el.value || "").length;
        el.setSelectionRange(n, n);
      } else if (isEditable(el)) {
        var sel = (el.ownerDocument.defaultView || root).getSelection();
        var range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) {
      /* email/number inputs do not support selection */
    }
  }

  function clearEl(el) {
    if (isTextControl(el)) {
      if (String(el.value || "") === "") return;
      nativeSetValue(el, "");
      fire(el, "input", { inputType: "deleteContentBackward" });
    } else if (isEditable(el)) {
      el.textContent = "";
      fire(el, "input", { inputType: "deleteContentBackward" });
    }
  }

  function focus(a) {
    var el = target(a, true);
    scrollIntoViewIfNeeded(el);
    focusEl(el);
    if (a.clear) clearEl(el);
    caretToEnd(el);
    return { focused: true, tag: tagOf(el), editable: isTextControl(el) || isEditable(el) };
  }

  // A link whose href is a javascript: URL: pages with a strict CSP block it, and the blocked default action is reported as an
  // error on this extension's page (Chrome lists "Running the JavaScript URL violates ... Content Security Policy"). The page's own
  // click handlers still run; only the navigation to the javascript: URL is cancelled for our synthetic click.
  function jsLinkOf(el) {
    try {
      var a = el && el.closest ? el.closest("a[href]") : null;
      return a && /^\s*javascript:/i.test(a.getAttribute("href") || "") ? a : null;
    } catch (e) {
      return null;
    }
  }

  /** {shiftKey, ctrlKey, altKey, metaKey} from ["shift", "ctrl", "alt", "cmd" ...] (v4). */
  function modInit(list) {
    var m = {};
    if (!Array.isArray(list)) return m;
    list.forEach(function (n) {
      n = String(n).toLowerCase();
      if (n === "shift") m.shiftKey = true;
      else if (n === "ctrl" || n === "control") m.ctrlKey = true;
      else if (n === "alt" || n === "option" || n === "opt") m.altKey = true;
      else if (n === "meta" || n === "cmd" || n === "command" || n === "super" || n === "win")
        m.metaKey = true;
    });
    return m;
  }

  function clickEl(el, x, y, button, double, mods, clicks) {
    var jsLink = jsLinkOf(el);
    var cancel = function (ev) {
      if (ev.isTrusted === false && jsLink && jsLink.contains(ev.target)) ev.preventDefault();
    };
    if (jsLink) root.addEventListener("click", cancel, true);
    try {
      clickElInner(el, x, y, button, double, mods, clicks);
    } finally {
      if (jsLink) root.removeEventListener("click", cancel, true);
    }
  }

  function clickElInner(el, x, y, button, double, mods, clicks) {
    var btn = button === "right" ? 2 : button === "middle" ? 1 : 0;
    var base = Object.assign(
      {
        clientX: x,
        clientY: y,
        button: btn,
        buttons: btn === 2 ? 2 : btn === 1 ? 4 : 1,
        view: root,
        detail: 1,
      },
      mods || {},
    );
    var times = clicks >= 1 ? Math.min(3, Math.floor(clicks)) : double ? 2 : 1;
    double = times === 2;
    for (var i = 1; i <= times; i++) {
      base.detail = i;
      fire(
        el,
        "pointerdown",
        Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base),
      );
      fire(el, "mousedown", base);
      if (i === 1) focusEl(closestFocusable(el) || el);
      fire(
        el,
        "pointerup",
        Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base),
      );
      fire(el, "mouseup", base);
      if (btn === 0) {
        // el.click() carries no modifier keys: with Ctrl / Shift / Cmd held a click event with them is dispatched instead.
        if (typeof el.click === "function" && i === 1 && !(mods && Object.keys(mods).length))
          el.click();
        else fire(el, "click", base);
      } else if (btn === 2) fire(el, "contextmenu", base);
      else fire(el, "auxclick", base);
    }
    if (times >= 2) fire(el, "dblclick", Object.assign({}, base, { detail: 2 }));
    if (times === 3) {
      // A triple click selects the paragraph (synthetic events do not: do what the browser would).
      try {
        var blk = el;
        while (blk.parentElement && /^inline/.test((styleOf(blk) || {}).display || ""))
          blk = blk.parentElement;
        var sel = root.getSelection();
        var rg = document.createRange();
        rg.selectNodeContents(blk);
        sel.removeAllRanges();
        sel.addRange(rg);
      } catch (e) {
        /* no selection API */
      }
    }
  }

  function closestFocusable(el) {
    var n = el;
    while (n && n.nodeType === 1) {
      if (n.tabIndex >= 0 || isTextControl(n) || isEditable(n)) return n;
      n = n.parentElement;
    }
    return null;
  }

  function click(a) {
    var el;
    var x;
    var y;
    if (a.ref == null && !a.selector && typeof a.x === "number" && typeof a.y === "number") {
      x = a.x;
      y = a.y;
      el = deepElementFromPoint(x, y);
      if (!el) throw new Fail("no_element", "nothing at " + x + "," + y);
    } else {
      el = target(a, false);
      scrollIntoViewIfNeeded(el);
      var c = centerOf(el);
      x = c.x;
      y = c.y;
    }
    if (el.disabled) throw new Fail("invalid", "the element is disabled");
    clickEl(el, x, y, a.button || "left", !!a.double, modInit(a.modifiers), Number(a.clicks) || 0);
    return { clicked: true, tag: tagOf(el) };
  }

  function insertText(el, s) {
    if (isTextControl(el)) {
      var v = String(el.value || "");
      var start = v.length;
      var end = v.length;
      try {
        if (typeof el.selectionStart === "number" && el.selectionStart != null) {
          start = el.selectionStart;
          end = el.selectionEnd;
        }
      } catch (e) {
        /* no selection API */
      }
      fire(el, "beforeinput", { inputType: "insertText", data: s });
      nativeSetValue(el, v.slice(0, start) + s + v.slice(end));
      try {
        el.setSelectionRange(start + s.length, start + s.length);
      } catch (e) {
        /* ignore */
      }
      fire(el, "input", { inputType: "insertText", data: s });
      return true;
    }
    if (isEditable(el)) {
      var ok = false;
      try {
        ok = document.execCommand && document.execCommand("insertText", false, s);
      } catch (e) {
        ok = false;
      }
      if (!ok) {
        el.textContent = (el.textContent || "") + s;
        fire(el, "input", { inputType: "insertText", data: s });
      }
      return true;
    }
    return false;
  }

  function submitFrom(el) {
    var init = { key: "Enter", code: "Enter", keyCode: 13, which: 13 };
    var go = fire(el, "keydown", init);
    if (go) fire(el, "keypress", Object.assign({ charCode: 13 }, init));
    if (go && tagOf(el) !== "textarea") {
      var form = el.form || (el.closest && el.closest("form"));
      if (form) {
        if (typeof form.requestSubmit === "function") form.requestSubmit();
        else form.submit();
      }
    }
    fire(el, "keyup", init);
  }

  function type(a) {
    var el = target(a, true);
    if (a.text == null) throw new Fail("invalid", "text is required");
    if (el.disabled || el.readOnly)
      throw new Fail("invalid", "the element is disabled or read-only");
    scrollIntoViewIfNeeded(el);
    focusEl(el);
    if (a.clear !== false) clearEl(el);
    caretToEnd(el);
    var s = String(a.text);
    if (!insertText(el, s))
      throw new Fail("invalid", "the element (" + tagOf(el) + ") does not accept text");
    fire(el, "change", {});
    if (a.submit) submitFrom(el);
    return { typed: true };
  }

  var KEYCODES = {
    Enter: 13,
    Tab: 9,
    Escape: 27,
    Backspace: 8,
    Delete: 46,
    ArrowUp: 38,
    ArrowDown: 40,
    ArrowLeft: 37,
    ArrowRight: 39,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    " ": 32,
    Space: 32,
  };

  function focusables() {
    var all = document.querySelectorAll(
      "a[href],button,input,select,textarea,[tabindex],[contenteditable]",
    );
    var list = [];
    for (var i = 0; i < all.length; i++) {
      var e = all[i];
      if (e.disabled || e.tabIndex < 0 || isHidden(e, styleOf(e))) continue;
      if (tagOf(e) === "input" && (e.getAttribute("type") || "").toLowerCase() === "hidden")
        continue;
      list.push(e);
    }
    return list;
  }

  /** "Enter", "Meta+a", several keys separated by spaces ("Meta+a Backspace"), `repeat` times (v4). */
  function press(a) {
    var spec = String(a.key || "");
    if (!spec) throw new Fail("invalid", "key is required");
    var keys = spec.trim() && /\s/.test(spec.trim()) ? spec.trim().split(/\s+/) : [spec];
    var times = Math.max(1, Math.min(100, Math.floor(Number(a.repeat)) || 1));
    for (var r = 0; r < times; r++) for (var k = 0; k < keys.length; k++) pressOne(keys[k]);
    return times > 1 ? { pressed: true, repeat: times } : { pressed: true };
  }

  function pressOne(spec) {
    var parts = spec.split("+");
    var key = parts.pop() || "+";
    var mods = {};
    parts.forEach(function (m) {
      mods[m.toLowerCase()] = true;
    });
    if (key === "Space") key = " ";
    var el = deepActive() || document.body;
    var init = {
      key: key,
      code:
        key.length === 1
          ? /[a-z]/i.test(key)
            ? "Key" + key.toUpperCase()
            : /\d/.test(key)
              ? "Digit" + key
              : ""
          : key,
      keyCode: KEYCODES[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0),
      ctrlKey: !!(mods.ctrl || mods.control),
      metaKey: !!(mods.meta || mods.cmd || mods.command),
      altKey: !!(mods.alt || mods.option),
      shiftKey: !!mods.shift,
    };
    init.which = init.keyCode;
    var go = fire(el, "keydown", init);
    var plain = !init.ctrlKey && !init.metaKey && !init.altKey;
    if (go) {
      if ((init.ctrlKey || init.metaKey) && key.toLowerCase() === "a") {
        if (isTextControl(el) && el.select) el.select();
        else document.execCommand && document.execCommand("selectAll");
      } else if (plain && key === "Enter") {
        fire(el, "keypress", Object.assign({ charCode: 13 }, init));
        if (tagOf(el) === "textarea" || isEditable(el)) insertText(el, "\n");
        else if (isTextControl(el)) {
          var form = el.form;
          if (form) typeof form.requestSubmit === "function" ? form.requestSubmit() : form.submit();
        } else if (tagOf(el) === "a" || tagOf(el) === "button") el.click();
      } else if (plain && key === "Tab") {
        var list = focusables();
        var idx = list.indexOf(el);
        var nxt = list[(idx + (init.shiftKey ? -1 : 1) + list.length) % list.length];
        if (nxt) focusEl(nxt);
      } else if (plain && key === "Backspace" && isTextControl(el)) {
        var v = String(el.value || "");
        var s0 = el.selectionStart != null ? el.selectionStart : v.length;
        var s1 = el.selectionEnd != null ? el.selectionEnd : v.length;
        var from = s0 === s1 ? Math.max(0, s0 - 1) : s0;
        nativeSetValue(el, v.slice(0, from) + v.slice(s1));
        fire(el, "input", { inputType: "deleteContentBackward" });
      } else if (
        plain &&
        key === " " &&
        (tagOf(el) === "button" || (tagOf(el) === "input" && /^(checkbox|radio)$/i.test(el.type)))
      ) {
        el.click();
      } else if (plain && key.length === 1) {
        fire(el, "keypress", Object.assign({ charCode: key.charCodeAt(0) }, init));
        insertText(el, init.shiftKey ? key.toUpperCase() : key);
      }
    }
    fire(el, "keyup", init);
  }

  function select(a) {
    var el = target(a, false);
    if (tagOf(el) !== "select")
      throw new Fail("invalid", "the element is a <" + tagOf(el) + ">, not a <select>; use click");
    if (el.disabled) throw new Fail("invalid", "the select is disabled");
    var found = null;
    var want;
    for (var i = 0; i < el.options.length; i++) {
      var o = el.options[i];
      if (a.value != null && o.value === String(a.value)) {
        found = o;
        break;
      }
    }
    if (!found && (a.label != null || a.value != null)) {
      want = squash(a.label != null ? a.label : a.value).toLowerCase();
      for (var j = 0; j < el.options.length; j++) {
        var oj = el.options[j];
        if (squash(oj.label || oj.text).toLowerCase() === want) {
          found = oj;
          break;
        }
      }
    }
    if (!found)
      throw new Fail(
        "no_element",
        "no option matches " + (a.label != null ? "label " + a.label : "value " + a.value),
      );
    focusEl(el);
    found.selected = true;
    nativeSetValue(el, found.value);
    fire(el, "input", {});
    fire(el, "change", {});
    return { selected: found.value };
  }

  function scrollTarget() {
    var se = document.scrollingElement || document.documentElement;
    if (!layoutAvailable() || se.scrollHeight > se.clientHeight + 2) return null; // the window scrolls
    // The page itself does not scroll (app shells): use the biggest scrollable element.
    var best = null;
    var bestArea = 0;
    var all = document.body ? document.body.querySelectorAll("*") : [];
    for (var i = 0; i < all.length && i < 8000; i++) {
      var e = all[i];
      if (e.scrollHeight <= e.clientHeight + 2) continue;
      var st = styleOf(e);
      if (!st || !/(auto|scroll|overlay)/.test(st.overflowY)) continue;
      var area = e.clientWidth * e.clientHeight;
      if (area > bestArea) {
        best = e;
        bestArea = area;
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ v2 helpers
  /** All elements matching `selector` in the document and in open shadow roots (document order, shadow content last). */
  function deepAll(selector) {
    var found = [];
    var stack = [document];
    var guard = 0;
    while (stack.length && guard++ < 20000) {
      var r = stack.shift();
      var list;
      try {
        list = r.querySelectorAll(selector);
      } catch (e) {
        throw new Fail("invalid", "bad selector: " + selector);
      }
      for (var i = 0; i < list.length; i++) found.push(list[i]);
      var all = r.querySelectorAll("*");
      for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) stack.push(all[j].shadowRoot);
    }
    return found;
  }

  /** innerText of one element (layout-aware), falling back to its text content. */
  function elementText(el) {
    var t =
      layoutAvailable() && typeof el.innerText === "string" ? el.innerText : el.textContent || "";
    return t
      .replace(/[ \t ]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function isScrollableStyle(st) {
    return (
      !!st &&
      (/(auto|scroll|overlay)/.test(st.overflowY) || /(auto|scroll|overlay)/.test(st.overflowX))
    );
  }

  /** True for an element (not the page itself) that scrolls on its own. */
  function scrollBox(el, st) {
    if (!layoutAvailable()) return false;
    var t = tagOf(el);
    if (t === "body" || t === "html" || t === "textarea" || t === "select" || t === "input")
      return false;
    st = st || styleOf(el);
    if (!isScrollableStyle(st)) return false;
    var vert =
      /(auto|scroll|overlay)/.test(st.overflowY) &&
      el.scrollHeight > el.clientHeight + 2 &&
      el.clientHeight > 40;
    var horiz =
      /(auto|scroll|overlay)/.test(st.overflowX) &&
      el.scrollWidth > el.clientWidth + 2 &&
      el.clientWidth > 40;
    return vert || horiz;
  }

  function scrollInfo(el) {
    var bits = [];
    if (el.scrollHeight > el.clientHeight + 2)
      bits.push(
        "y=" + Math.round(el.scrollTop) + "/" + Math.max(0, el.scrollHeight - el.clientHeight),
      );
    if (el.scrollWidth > el.clientWidth + 2)
      bits.push(
        "x=" + Math.round(el.scrollLeft) + "/" + Math.max(0, el.scrollWidth - el.clientWidth),
      );
    return "(" + bits.join(" ") + ")";
  }

  function cssPath(el) {
    var parts = [];
    var n = el;
    var guard = 0;
    while (n && n.nodeType === 1 && guard++ < 12) {
      var t = tagOf(n);
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) {
        parts.unshift(t + "#" + n.id);
        break;
      }
      var part = t;
      var cls = (n.getAttribute("class") || "")
        .trim()
        .split(/\s+/)
        .filter(function (c) {
          return c && /^[A-Za-z_][\w-]*$/.test(c);
        })
        .slice(0, 2);
      if (cls.length) part += "." + cls.join(".");
      var p = n.parentElement;
      if (p) {
        var same = 0;
        var idx = 0;
        for (var c = p.firstElementChild; c; c = c.nextElementSibling) {
          if (tagOf(c) === t) {
            same++;
            if (c === n) idx = same;
          }
        }
        if (same > 1) part += ":nth-of-type(" + idx + ")";
      }
      parts.unshift(part);
      n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
    }
    return parts.join(" > ");
  }

  function describeEl(el) {
    if (!el || el.nodeType !== 1) return "";
    var s = tagOf(el);
    if (el.id) s += "#" + el.id;
    var nm =
      el.getAttribute &&
      (el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("placeholder"));
    if (nm) s += ' "' + clip(nm, 40) + '"';
    return s;
  }

  var SECRET_KEY =
    /pass(word|wd|code)?|secret|token|auth|session|jwt|credential|api[-_]?key|private|otp|cvv|cvc|card|ssn|bearer|csrf|xsrf|signature|cookie/i;
  /** SECRET_KEY for visible prose (labels, placeholders): whole words, so "Author" or "Passport" stay readable. */
  var SECRET_LABEL =
    /\b(password|passcode|cvv|cvc|security code|card number|credit card|one[- ]time|verification code|2fa|otp|(api|access|auth|secret|private)[ _-]?(key|token)|ssn|social security)\b/i;
  // Attributes such as data-token="…" or data-api-key="…", as serialised (always double-quoted).
  var SECRET_ATTR =
    /(\s[\w:.-]*(?:secret|token|passw(?:or)?d|session|jwt|credential|api[-_]?key|csrf|xsrf|signature)[\w:.-]*=")[^"]*"/gi;

  /** Serialises an element for the model with secret-bearing values hidden. */
  function safeHtml(el, inner) {
    var clone = el.cloneNode(true);
    var srcs = el.querySelectorAll ? el.querySelectorAll("input,textarea,meta") : [];
    var nodes = clone.querySelectorAll ? clone.querySelectorAll("input,textarea,meta") : [];
    for (var i = -1; i < nodes.length; i++) {
      // The original element answers secretKind (its labels live in the page, not in the detached clone).
      var src = i < 0 ? el : srcs[i];
      var n = i < 0 ? clone : nodes[i];
      if (!n.getAttribute) continue;
      var t = tagOf(n);
      if (t === "meta") {
        // <meta name="csrf-token" content="…">
        var mn = n.getAttribute("name") || "";
        if (/csrf|xsrf|token|secret|api[-_]?key/i.test(mn) && n.hasAttribute("content"))
          n.setAttribute("content", "[hidden]");
      } else if (secretKind(src)) {
        if (n.hasAttribute("value")) n.setAttribute("value", "[hidden]");
        if (t === "textarea") n.textContent = "[hidden]";
      }
    }
    return (inner ? clone.innerHTML : clone.outerHTML).replace(SECRET_ATTR, '$1[hidden]"');
  }

  // ------------------------------------------------------------------ v2: dom
  var DEFAULT_STYLE_PROPS = [
    "display",
    "position",
    "visibility",
    "opacity",
    "z-index",
    "overflow",
    "overflow-x",
    "overflow-y",
    "width",
    "height",
    "min-width",
    "min-height",
    "max-width",
    "max-height",
    "margin",
    "padding",
    "border",
    "box-sizing",
    "top",
    "left",
    "right",
    "bottom",
    "flex",
    "flex-direction",
    "justify-content",
    "align-items",
    "gap",
    "grid-template-columns",
    "color",
    "background-color",
    "background-image",
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "text-align",
    "text-decoration",
    "text-transform",
    "cursor",
    "pointer-events",
    "transform",
    "transition",
    "animation",
    "content",
  ];

  function pageSource(a) {
    var max = Number(a.max_chars) > 0 ? Math.min(Math.floor(Number(a.max_chars)), 200000) : 30000;
    var off = Number(a.offset) > 0 ? Math.floor(Number(a.offset)) : 0;
    var html = safeHtml(document.documentElement, false);
    var dt = document.doctype ? "<!DOCTYPE " + document.doctype.name + ">\n" : "";
    html = dt + html;
    var total = html.length;
    var part = html.slice(off, off + max);
    var r = {
      url: location.href,
      title: document.title,
      mode: "source",
      html: part,
      total_chars: total,
      truncated: off + max < total,
    };
    if (r.truncated) r.next_offset = off + max;
    return r;
  }

  function dom(a) {
    var mode = String(a.mode || "outer_html");
    if (mode === "source") return pageSource(a);
    var max = Number(a.max_chars) > 0 ? Math.min(Math.floor(Number(a.max_chars)), 200000) : 20000;
    var off = Number(a.offset) > 0 ? Math.floor(Number(a.offset)) : 0;
    if (mode === "selection") {
      var sel = (root.getSelection && root.getSelection()) || null;
      var st0 = sel ? String(sel.toString()) : "";
      var ae = deepActive();
      if (
        !st0 &&
        ae &&
        typeof ae.selectionStart === "number" &&
        ae.selectionEnd > ae.selectionStart &&
        ae.type !== "password"
      ) {
        st0 = String(ae.value).slice(ae.selectionStart, ae.selectionEnd);
      }
      return {
        url: location.href,
        mode: mode,
        text: st0.slice(0, max),
        length: st0.length,
        truncated: st0.length > max,
      };
    }
    var multi = !!a.selector && !(a.ref != null && a.ref !== "");
    var el = target(a, false);
    var matches = 1;
    if (multi) {
      try {
        matches = document.querySelectorAll(String(a.selector)).length || 1;
      } catch (e) {
        matches = 1;
      }
    }
    var base = {
      url: location.href,
      mode: mode,
      tag: tagOf(el),
      ref: refOf(el),
      selector_hint: cssPath(el),
      matches: matches,
    };
    var cs = styleOf(el);
    var out;
    if (mode === "outer_html" || mode === "inner_html") {
      var html = safeHtml(el, mode === "inner_html");
      var total = html.length;
      out = { html: html.slice(off, off + max), total_chars: total, truncated: off + max < total };
      if (out.truncated) out.next_offset = off + max;
      if (el.shadowRoot)
        out.shadow_root =
          "open (" +
          el.shadowRoot.childElementCount +
          " children; query inside it with a selector)";
    } else if (mode === "inner_text" || mode === "text_content") {
      var tx = secretKind(el)
        ? "[hidden]"
        : mode === "inner_text"
          ? elementText(el)
          : String(el.textContent || "");
      out = {
        text: tx.slice(off, off + max),
        total_chars: tx.length,
        truncated: off + max < tx.length,
      };
      if (out.truncated) out.next_offset = off + max;
    } else if (mode === "attributes") {
      var attrs = {};
      // A card number, one-time code or token field is as secret as a password (secretKind), in any mode.
      var secretField = !!secretKind(el);
      for (var i = 0; i < el.attributes.length; i++) {
        var at = el.attributes[i];
        var secret =
          (at.name === "value" &&
            (secretField ||
              (tagOf(el) === "input" && /^(password|hidden)$/i.test(el.getAttribute("type") || "")))) ||
          (SECRET_KEY.test(at.name) && at.name !== "aria-label");
        attrs[at.name] = secret ? "[hidden]" : String(at.value).slice(0, 500);
      }
      var props = {
        id: el.id || "",
        classes: Array.prototype.slice.call(el.classList || []),
        role: el.getAttribute("role") || "",
        name: controlLabel(el) || contentName(el),
      };
      if ("href" in el && el.href) props.href = String(el.href);
      if ("src" in el && el.src) props.src = String(el.src);
      if ("disabled" in el) props.disabled = !!el.disabled;
      if ("checked" in el && el.type !== undefined) props.checked = !!el.checked;
      if (
        "value" in el &&
        typeof el.value === "string" &&
        el.type !== "password" &&
        el.type !== "hidden" &&
        !secretField &&
        !SECRET_KEY.test(el.name || "")
      )
        props.value = clip(el.value, 300);
      if (el.dataset) {
        props.dataset = {};
        for (var dk in el.dataset)
          props.dataset[dk] = SECRET_KEY.test(dk) ? "[hidden]" : String(el.dataset[dk]).slice(0, 500);
      }
      out = { attributes: attrs, properties: props };
    } else if (mode === "computed_style") {
      var want =
        Array.isArray(a.properties) && a.properties.length
          ? a.properties.map(String).slice(0, 80)
          : DEFAULT_STYLE_PROPS;
      var styles = {};
      want.forEach(function (pn) {
        if (cs) styles[pn] = cs.getPropertyValue(pn);
      });
      out = { styles: styles };
    } else if (mode === "box") {
      var r = el.getBoundingClientRect();
      var vw = root.innerWidth || document.documentElement.clientWidth;
      var vh = root.innerHeight || document.documentElement.clientHeight;
      var inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
      var cover = null;
      if (inView && layoutAvailable()) {
        var top = deepElementFromPoint(
          Math.min(vw - 1, Math.max(0, r.left + r.width / 2)),
          Math.min(vh - 1, Math.max(0, r.top + r.height / 2)),
        );
        if (top && !contains(el, top) && !contains(top, el)) cover = describeEl(top);
      }
      out = {
        rect: {
          x: Math.round(r.left * 100) / 100,
          y: Math.round(r.top * 100) / 100,
          width: Math.round(r.width * 100) / 100,
          height: Math.round(r.height * 100) / 100,
        },
        page: {
          x: Math.round((r.left + (root.scrollX || 0)) * 100) / 100,
          y: Math.round((r.top + (root.scrollY || 0)) * 100) / 100,
        },
        client: { width: el.clientWidth, height: el.clientHeight },
        scroll: {
          width: el.scrollWidth,
          height: el.scrollHeight,
          top: Math.round(el.scrollTop),
          left: Math.round(el.scrollLeft),
        },
        in_viewport: inView,
        covered_by: cover,
        visible:
          !!cs &&
          cs.display !== "none" &&
          cs.visibility !== "hidden" &&
          Number(cs.opacity) > 0 &&
          (r.width > 0 || r.height > 0),
        position: cs ? cs.position : "",
        z_index: cs ? cs.zIndex : "",
        margin: cs ? cs.margin : "",
        padding: cs ? cs.padding : "",
        border: cs ? cs.border : "",
      };
    } else if (mode === "path") {
      var chain = [];
      var n = el;
      var g = 0;
      while (n && n.nodeType === 1 && g++ < 30) {
        chain.unshift(describeEl(n));
        n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
      }
      out = { path: chain };
    } else {
      throw new Fail(
        "invalid",
        "mode must be outer_html, inner_html, inner_text, text_content, attributes, computed_style, box, path, selection or source",
      );
    }
    return Object.assign(base, out);
  }

  // ------------------------------------------------------------------ v2: hover
  var lastHover = null; // the element the last synthetic hover ended on: leaving it is part of the next hover
  function ancestry(el) {
    var chain = [];
    var n = el;
    while (n && n.nodeType === 1) {
      chain.unshift(n);
      n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
    }
    return chain;
  }

  function hoverEl(el, x, y) {
    var chain = ancestry(el);
    var base = { clientX: x, clientY: y, view: root, button: 0, buttons: 0 };
    var ptr = Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base);
    // The pointer leaves what it was on before (menus that close on mouseleave / mouseout), the way a moving mouse does.
    if (lastHover && lastHover !== el && lastHover.isConnected) {
      var prevChain = ancestry(lastHover);
      fire(lastHover, "pointerout", ptr);
      fire(lastHover, "mouseout", base);
      for (var k = prevChain.length - 1; k >= 0; k--) {
        if (chain.indexOf(prevChain[k]) >= 0) continue;
        fire(prevChain[k], "pointerleave", Object.assign({}, ptr, { bubbles: false }));
        fire(prevChain[k], "mouseleave", Object.assign({}, base, { bubbles: false }));
      }
    }
    chain.forEach(function (c) {
      fire(c, "pointerenter", Object.assign({}, ptr, { bubbles: false }));
      fire(c, "mouseenter", Object.assign({}, base, { bubbles: false }));
    });
    fire(el, "pointerover", ptr);
    fire(el, "mouseover", base);
    fire(el, "pointermove", ptr);
    fire(el, "mousemove", base);
    lastHover = el;
  }

  function hoverInfo(el) {
    var tip = "";
    var title = "";
    var n = el;
    var g = 0;
    while (n && n.nodeType === 1 && g++ < 8) {
      if (!title && n.getAttribute("title")) title = squash(n.getAttribute("title"));
      var d = n.getAttribute("aria-describedby") || n.getAttribute("aria-labelledby");
      if (!tip && d) tip = textOfIds(n, d);
      n = n.parentElement;
    }
    var tips = [];
    try {
      deepAll('[role="tooltip"],[role="menu"],[role="listbox"],[popover]').forEach(function (e) {
        var st = styleOf(e);
        if (isHidden(e, st) || (layoutAvailable() && zeroSize(e))) return;
        tips.push({
          role: e.getAttribute("role") || "popover",
          ref: refOf(e),
          text: clip(elementText(e), 300),
        });
      });
    } catch (e2) {
      /* ignore */
    }
    var cs = styleOf(el);
    return {
      tag: tagOf(el),
      ref: refOf(el),
      name: clip(contentName(el), 100),
      title: title,
      tooltip: tip || (tips[0] && tips[0].text) || "",
      popups: tips.slice(0, 5),
      cursor: cs ? cs.cursor : "",
    };
  }

  function hover(a) {
    var el;
    var x;
    var y;
    if (a.ref == null && !a.selector && typeof a.x === "number" && typeof a.y === "number") {
      x = a.x;
      y = a.y;
      el = deepElementFromPoint(x, y);
      if (!el) throw new Fail("no_element", "nothing at " + x + "," + y);
    } else {
      el = target(a, false);
      scrollIntoViewIfNeeded(el);
      var c = centerOf(el);
      x = c.x;
      y = c.y;
    }
    if (a.synthetic !== false) hoverEl(el, x, y);
    var r = hoverInfo(el);
    r.hovered = true;
    r.x = x;
    r.y = y;
    return r;
  }

  /** What is at a viewport point (a click by x/y reports what it hit, so a miss is visible). */
  function at(a) {
    var el = deepElementFromPoint(Number(a.x), Number(a.y));
    if (!el) return { hit: "" };
    return a.ref ? { hit: describeEl(el), ref: refOf(el), tag: tagOf(el) } : { hit: describeEl(el) };
  }

  function hover_info(a) {
    var el = target(a, false);
    var r = hoverInfo(el);
    r.hovered = true;
    return r;
  }

  // ------------------------------------------------------------------ v2: scroll
  function windowScroll() {
    var se = document.scrollingElement || document.documentElement;
    return {
      x: Math.round(root.scrollX || se.scrollLeft || 0),
      y: Math.round(root.scrollY || se.scrollTop || 0),
      w: se.scrollWidth,
      h: se.scrollHeight,
      cw: root.innerWidth || se.clientWidth,
      ch: root.innerHeight || se.clientHeight,
    };
  }

  function scrollResult(box, el) {
    var x;
    var y;
    var w;
    var h;
    var cw;
    var ch;
    if (box) {
      x = box.scrollLeft;
      y = box.scrollTop;
      w = box.scrollWidth;
      h = box.scrollHeight;
      cw = box.clientWidth;
      ch = box.clientHeight;
    } else {
      var ws = windowScroll();
      x = ws.x;
      y = ws.y;
      w = ws.w;
      h = ws.h;
      cw = ws.cw;
      ch = ws.ch;
    }
    x = Math.round(x);
    y = Math.round(y);
    var r = {
      scroll_y: y,
      scroll_height: h,
      scroll_x: x,
      scroll_width: w,
      client_height: ch,
      client_width: cw,
      at_top: y <= 0,
      at_bottom: y + ch >= h - 2,
      at_left: x <= 0,
      at_right: x + cw >= w - 2,
      target: box ? describeEl(box) : "window",
    };
    r.at_end = r.at_bottom;
    if (box) r.ref = refOf(box);
    return r;
  }

  function scrollableAncestor(el) {
    var n = el;
    var g = 0;
    while (n && n.nodeType === 1 && g++ < 60) {
      var t = tagOf(n);
      if (t === "body" || t === "html") return null;
      if (scrollBox(n)) return n;
      n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
    }
    return null;
  }

  function scroll(a) {
    var el = (a.ref != null && a.ref !== "") || a.selector ? target(a, false) : null;
    // v4: at a viewport point (the pane under the pointer scrolls, like a wheel there) and by an amount of wheel ticks (100 px each).
    var fromPoint = false;
    if (!el && typeof a.x === "number" && typeof a.y === "number") {
      var at = deepElementFromPoint(a.x, a.y);
      if (at) el = scrollBox(at) ? at : scrollableAncestor(at) || null;
      fromPoint = true;
    }
    if (
      Number(a.amount) > 0 &&
      (a.direction === "down" ||
        a.direction === "up" ||
        a.direction === "left" ||
        a.direction === "right")
    ) {
      var px = Math.round(Number(a.amount) * 100);
      if (a.direction === "down") a = Object.assign({}, a, { dy: px, direction: null });
      else if (a.direction === "up") a = Object.assign({}, a, { dy: -px, direction: null });
      else if (a.direction === "right") a = Object.assign({}, a, { dx: px, direction: null });
      else a = Object.assign({}, a, { dx: -px, direction: null });
    }
    var d = a.direction || a.to;
    var move = d != null || typeof a.dy === "number" || typeof a.dx === "number";
    if (el && !move && !fromPoint) {
      try {
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      } catch (e) {
        el.scrollIntoView();
      }
      return scrollResult(scrollableAncestor(el), el);
    }
    var box = el ? (scrollBox(el) ? el : scrollableAncestor(el)) : null;
    if (el && !box) box = null; // the page itself scrolls
    if (!el) box = scrollTarget();
    var vh = box ? box.clientHeight : root.innerHeight || document.documentElement.clientHeight;
    var vw = box ? box.clientWidth : root.innerWidth || document.documentElement.clientWidth;
    var cur = box
      ? { x: box.scrollLeft, y: box.scrollTop, w: box.scrollWidth, h: box.scrollHeight }
      : (function () {
          var s = windowScroll();
          return { x: s.x, y: s.y, w: s.w, h: s.h };
        })();
    var toY = cur.y;
    var toX = cur.x;
    if (typeof a.dy === "number") toY = cur.y + a.dy;
    if (typeof a.dx === "number") toX = cur.x + a.dx;
    if (d === "up") toY = cur.y - vh * 0.85;
    else if (d === "top" || d === "start") toY = 0;
    else if (d === "bottom" || d === "end") toY = cur.h;
    else if (d === "down" || (d == null && typeof a.dy !== "number" && typeof a.dx !== "number"))
      toY = cur.y + vh * 0.85;
    else if (d === "left") toX = cur.x - vw * 0.85;
    else if (d === "right") toX = cur.x + vw * 0.85;
    else if (d != null)
      throw new Fail("invalid", "direction must be down, up, top, bottom, left or right");
    // Safari (a.wheel_events): the page gets the real wheel first, like a browser does; a page that handles the wheel itself (maps,
    // virtual lists, carousels) calls preventDefault and then the pane is NOT scrolled natively.
    var wheelSent = false;
    var wheelHandled = false;
    if (
      a.wheel_events &&
      d !== "top" &&
      d !== "start" &&
      d !== "bottom" &&
      d !== "end" &&
      (toY !== cur.y || toX !== cur.x)
    ) {
      var wx = typeof a.x === "number" ? a.x : (root.innerWidth || 800) / 2;
      var wy = typeof a.y === "number" ? a.y : (root.innerHeight || 600) / 2;
      var wt =
        box && !fromPoint ? box : deepElementFromPoint(wx, wy) || box || document.documentElement;
      try {
        var wev = new WheelEvent("wheel", {
          deltaX: toX - cur.x,
          deltaY: toY - cur.y,
          deltaMode: 0,
          clientX: wx,
          clientY: wy,
          view: root,
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        wheelHandled = wt.dispatchEvent(wev) === false;
        wheelSent = true;
      } catch (e3) {
        /* no WheelEvent constructor: scroll natively */
      }
    }
    if (wheelHandled) {
      // nothing native: the page's own wheel handler did the work (its scroll listeners already ran)
    } else if (box) {
      box.scrollTop = toY;
      box.scrollLeft = toX;
    } else {
      try {
        root.scrollTo({ top: toY, left: toX, behavior: "instant" });
      } catch (e2) {
        root.scrollTo(toX, toY);
      }
    }
    var res = scrollResult(box, el);
    res.moved = Math.round(cur.x) !== res.scroll_x || Math.round(cur.y) !== res.scroll_y;
    if (wheelSent) {
      res.wheel_event = true;
      if (wheelHandled) res.wheel_handled = true; // the page took the wheel (preventDefault): look at the page, not at scroll_y
    }
    return res;
  }

  // ------------------------------------------------------------------ v2: find / select text
  function find(a) {
    if (a.query != null && String(a.query).trim() && (a.text == null || a.text === ""))
      return findByQuery(a);
    var needle = String(a.text == null ? "" : a.text);
    if (!needle)
      throw new Fail("invalid", "pass query (describe the element) or text (words on the page)");
    var cs = !!a.case_sensitive;
    var limit = Number(a.limit) > 0 ? Math.min(Math.floor(Number(a.limit)), 100) : 20;
    var hay = cs ? needle : needle.toLowerCase();
    var matches = [];
    var total = 0;
    var first = null;
    var roots = [document.body || document.documentElement];
    var seen = 0;
    while (roots.length && seen++ < 5000) {
      var rt = roots.shift();
      if (!rt) continue;
      var tw = document.createTreeWalker(rt, 4 /* SHOW_TEXT */, null);
      var node;
      while ((node = tw.nextNode())) {
        var pe = node.parentElement;
        if (!pe || SKIP[tagOf(pe)]) continue;
        var val = node.nodeValue || "";
        if (!val || val.length < needle.length) continue;
        var h = cs ? val : val.toLowerCase();
        var at = h.indexOf(hay);
        if (at < 0) continue;
        var st = styleOf(pe);
        if (isHidden(pe, st) || pe.closest("[hidden],[aria-hidden=true]")) continue;
        while (at >= 0) {
          total++;
          if (matches.length < limit) {
            var rg = document.createRange();
            rg.setStart(node, at);
            rg.setEnd(node, at + needle.length);
            var rc = rg.getBoundingClientRect();
            var vw = root.innerWidth || document.documentElement.clientWidth;
            var vh = root.innerHeight || document.documentElement.clientHeight;
            matches.push({
              text: val.substr(at, needle.length),
              context: clip(val.slice(Math.max(0, at - 60), at + needle.length + 60), 200),
              tag: tagOf(pe),
              ref: refOf(pe),
              in_viewport: rc.bottom > 0 && rc.right > 0 && rc.top < vh && rc.left < vw,
              rect: {
                x: Math.round(rc.left),
                y: Math.round(rc.top),
                width: Math.round(rc.width),
                height: Math.round(rc.height),
              },
            });
            if (!first) first = { node: node, at: at, el: pe };
          }
          at = h.indexOf(hay, at + needle.length);
        }
      }
      // open shadow roots hold text too
      var els = rt.querySelectorAll ? rt.querySelectorAll("*") : [];
      for (var i = 0; i < els.length; i++) if (els[i].shadowRoot) roots.push(els[i].shadowRoot);
    }
    var res = { count: total, shown: matches.length, matches: matches };
    if (a.select && first) {
      var r2 = document.createRange();
      r2.setStart(first.node, first.at);
      r2.setEnd(first.node, first.at + needle.length);
      var sel = root.getSelection();
      sel.removeAllRanges();
      sel.addRange(r2);
      try {
        first.el.scrollIntoView({ block: "center", behavior: "instant" });
      } catch (e) {
        first.el.scrollIntoView();
      }
      res.selected = true;
    }
    var shows = function (m) {
      return m.rect.width > 0 && m.rect.height > 0;
    };
    var layout = layoutAvailable();
    if (total === 0 || (layout && !matches.some(shows))) {
      // Menus split a shortcut letter into its own span ("C<u>h</u>art"): match the innermost elements whose whole
      // text reads as the needle when spacing is ignored. Also when every plain match is invisible (a status bar's
      // "Count Numbers" while the open menu says "N<u>u</u>mber").
      var flat = function (t) {
        t = String(t || "").replace(/\s+/g, "");
        return cs ? t : t.toLowerCase();
      };
      var want = flat(needle);
      var all = want ? document.querySelectorAll("body *") : [];
      var added = 0;
      for (var k = 0; k < all.length && added < limit; k++) {
        var el = all[k];
        if (SKIP[tagOf(el)] || flat(el.textContent).indexOf(want) < 0) continue;
        var inner = false;
        for (var c = el.firstElementChild; c && !inner; c = c.nextElementSibling)
          inner = flat(c.textContent).indexOf(want) >= 0;
        if (inner || isHidden(el, styleOf(el))) continue;
        var rb = el.getBoundingClientRect();
        if (layout && !(rb.width > 0 && rb.height > 0)) continue;
        var known = false;
        for (var mi = 0; mi < matches.length && !known; mi++) known = matches[mi].ref === refOf(el);
        if (known) continue;
        total++;
        added++;
        matches.push({
          text: clip(squash(el.textContent), 120),
          tag: tagOf(el),
          ref: refOf(el),
          in_viewport: rb.bottom > 0 && rb.right > 0 && rb.top < (root.innerHeight || 0) && rb.left < (root.innerWidth || 0),
          rect: { x: Math.round(rb.left), y: Math.round(rb.top), width: Math.round(rb.width), height: Math.round(rb.height) },
        });
      }
      // What can be clicked now first: visible, then on screen.
      matches.sort(function (x, y) {
        return (shows(y) - shows(x)) || (y.in_viewport - x.in_viewport);
      });
      matches.length = Math.min(matches.length, limit);
      res.count = total;
      res.shown = matches.length;
      if (total === 0) {
        var pt = squash(pageText()).toLowerCase();
        if (pt.indexOf(cs ? needle : needle.toLowerCase()) >= 0)
          res.note =
            "the text spans several elements (found in the page text but not inside one text node)";
      }
    }
    return res;
  }

  // ------------------------------------------------------------------ v4: find an element by description (no LLM: a ranking)
  var FIND_STOP = {
    the: 1,
    a: 1,
    an: 1,
    of: 1,
    to: 1,
    for: 1,
    on: 1,
    in: 1,
    and: 1,
    or: 1,
    with: 1,
    my: 1,
    me: 1,
    please: 1,
    that: 1,
    this: 1,
    is: 1,
    it: 1,
    at: 1,
    by: 1,
    element: 1,
    elements: 1,
    page: 1,
    find: 1,
    click: 1,
    near: 1,
  };
  // Words a person uses for a kind of control, mapped to the roles the outline gives them.
  var FIND_ROLES = {
    button: ["button"],
    btn: ["button"],
    link: ["link"],
    checkbox: ["checkbox"],
    radio: ["radio"],
    switch: ["switch"],
    toggle: ["switch", "checkbox"],
    input: ["textbox", "searchbox", "combobox"],
    field: ["textbox", "searchbox", "combobox"],
    box: ["textbox", "searchbox"],
    textbox: ["textbox", "searchbox"],
    textarea: ["textbox"],
    search: ["searchbox", "textbox"],
    dropdown: ["combobox", "listbox"],
    select: ["combobox", "listbox"],
    menu: ["menuitem", "menu", "combobox"],
    tab: ["tab"],
    slider: ["slider"],
    heading: ["heading"],
    title: ["heading"],
    image: ["img"],
    img: ["img"],
    upload: ["file"],
    file: ["file"],
  };

  function findWords(s) {
    return String(s || "")
      .toLowerCase()
      .split(/[^a-z0-9\u00c0-\uffff]+/)
      .filter(function (w) {
        return w && !FIND_STOP[w];
      });
  }

  function hasWord(hay, w) {
    if (!hay) return 0;
    var i = hay.indexOf(w);
    if (i < 0) return 0;
    var before = i === 0 || !/[a-z0-9]/.test(hay.charAt(i - 1));
    var after = i + w.length >= hay.length || !/[a-z0-9]/.test(hay.charAt(i + w.length));
    return before && after ? 2 : 1;
  }

  function findByQuery(a) {
    var query = String(a.query);
    var words = findWords(query);
    if (!words.length)
      throw new Fail("invalid", 'describe the element, e.g. "search box" or "blue Sign in button"');
    var limit = Number(a.limit) > 0 ? Math.min(Math.floor(Number(a.limit)), 20) : 8;
    var list = deepAll(
      "a[href],button,input,select,textarea,summary,label,img[alt],[role],[tabindex],[contenteditable],[onclick],h1,h2,h3,h4,h5,h6,[aria-label],[data-testid]",
    );
    var vw = root.innerWidth || document.documentElement.clientWidth;
    var vh = root.innerHeight || document.documentElement.clientHeight;
    var rows = [];
    for (var i = 0; i < list.length && i < 4000; i++) {
      var el = list[i];
      var st = styleOf(el);
      if (isHidden(el, st) || el.closest("[hidden],[aria-hidden=true]")) continue;
      var c = classify(el, st);
      var role = c ? c.role : el.getAttribute("role") || tagOf(el);
      var nm = "";
      try {
        nm = c && c.kind === "action" ? describeAction(el, role).name : contentName(el);
      } catch (e) {
        nm = "";
      }
      nm = squash(
        nm ||
          el.getAttribute("aria-label") ||
          el.getAttribute("title") ||
          el.getAttribute("alt") ||
          "",
      ).toLowerCase();
      var sec = secretKind(el);
      var ph = squash(el.getAttribute("placeholder") || "").toLowerCase();
      var aux = squash(
        [
          el.getAttribute("aria-label"),
          el.getAttribute("title"),
          el.getAttribute("alt"),
          el.getAttribute("data-testid"),
        ].join(" "),
      ).toLowerCase();
      var ids = String(
        (el.id || "") +
          " " +
          (el.getAttribute("name") || "") +
          " " +
          (typeof el.className === "string" ? el.className : ""),
      ).toLowerCase();
      var href = String(el.getAttribute("href") || "").toLowerCase();
      var txt = sec
        ? ""
        : squash(
            el.value && typeof el.value === "string" && el.type !== "password"
              ? el.value
              : el.textContent,
          )
            .slice(0, 200)
            .toLowerCase();
      var roles = [String(role).toLowerCase(), tagOf(el)];
      var score = 0;
      var matched = 0;
      for (var k = 0; k < words.length; k++) {
        var w = words[k];
        var s1 = 0;
        var wr = FIND_ROLES[w];
        if (wr && wr.indexOf(roles[0]) >= 0) s1 += 3;
        else if (roles[0] === w || roles[1] === w) s1 += 3;
        s1 += hasWord(nm, w) * 3;
        s1 += hasWord(ph, w) * 2 + hasWord(aux, w) * 2;
        s1 += hasWord(ids, w) + hasWord(href, w) + (nm ? 0 : hasWord(txt, w));
        if (s1 > 0) {
          matched++;
          score += s1;
        }
      }
      if (!matched) continue;
      if (c && c.kind === "action") score += 1; // something to act on beats a bare label
      var rc = el.getBoundingClientRect();
      var inView =
        rc.bottom > 0 &&
        rc.right > 0 &&
        rc.top < vh &&
        rc.left < vw &&
        (rc.width > 0 || rc.height > 0);
      rows.push({
        el: el,
        role: String(role),
        name: nm,
        matched: matched,
        score: score,
        inView: inView,
        rc: rc,
      });
    }
    rows.sort(function (x, y) {
      return y.matched - x.matched || y.score - x.score || (y.inView ? 1 : 0) - (x.inView ? 1 : 0);
    });
    var best = rows.length ? rows[0].matched : 0;
    // Only rows that match as many words as the best one (or all but one for long descriptions): fewer, better matches.
    var keep = rows.filter(function (r) {
      return (
        r.matched >=
        Math.max(1, Math.min(best, words.length === 1 ? 1 : best - (words.length > 3 ? 1 : 0)))
      );
    });
    var out = keep.slice(0, limit).map(function (r) {
      var d = classify(r.el, styleOf(r.el));
      var info =
        d && d.kind === "action" ? describeAction(r.el, r.role) : { name: r.name, bits: [] };
      return {
        ref: refOf(r.el),
        role: r.role,
        name: clip(info.name || r.name, 100),
        bits: info.bits.slice(0, 4),
        score: r.score,
        in_viewport: r.inView,
        rect: {
          x: Math.round(r.rc.left),
          y: Math.round(r.rc.top),
          width: Math.round(r.rc.width),
          height: Math.round(r.rc.height),
        },
      };
    });
    var res = { query: query, count: keep.length, shown: out.length, matches: out };
    if (!out.length)
      res.note =
        "nothing on the page matches that description; take a snapshot (or scroll and look again), or search the page text with find text=...";
    else if (!out[0].in_viewport)
      res.note =
        "the best match is off screen: scroll to it with its ref before clicking by coordinates";
    return res;
  }

  // ------------------------------------------------------------------ v4: form_input (set a control's value by ref)
  function truthy(v) {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    var s = String(v).trim().toLowerCase();
    if (/^(true|on|yes|checked|1|y)$/.test(s)) return true;
    if (/^(false|off|no|unchecked|0|n|)$/.test(s)) return false;
    throw new Fail("invalid", "for a checkbox or switch, value must be true or false");
  }

  function optionFor(sel, want) {
    var w = squash(want).toLowerCase();
    var o;
    for (var i = 0; i < sel.options.length; i++) {
      o = sel.options[i];
      if (o.value === String(want)) return o;
    }
    for (var j = 0; j < sel.options.length; j++) {
      o = sel.options[j];
      if (squash(o.label || o.text).toLowerCase() === w) return o;
    }
    for (var k = 0; k < sel.options.length; k++) {
      o = sel.options[k];
      if (
        w &&
        squash(o.label || o.text)
          .toLowerCase()
          .indexOf(w) >= 0
      )
        return o;
    }
    return null;
  }

  function form_input(a) {
    if (a.value === undefined)
      throw new Fail(
        "invalid",
        "value is required (text, number, true / false, or a list for a multi-select)",
      );
    var el = target(a, false);
    var t = tagOf(el);
    var ty = t === "input" ? (el.getAttribute("type") || "text").toLowerCase() : t;
    var role = (el.getAttribute("role") || "").toLowerCase();
    if (el.disabled || el.getAttribute("aria-disabled") === "true")
      throw new Fail("invalid", "the element is disabled");
    scrollIntoViewIfNeeded(el);
    var val = a.value;
    if (t === "select") {
      var wants = Array.isArray(val) ? val : [val];
      if (!el.multiple && wants.length > 1)
        throw new Fail("invalid", "this <select> takes one value; it is not a multi-select");
      var picked = [];
      wants.forEach(function (w) {
        var o = optionFor(el, w);
        if (!o) {
          var have = [];
          for (var i = 0; i < el.options.length && i < 12; i++)
            have.push(clip(el.options[i].label || el.options[i].text, 40));
          throw new Fail(
            "no_element",
            "no option matches " +
              JSON.stringify(String(w)) +
              " (options: " +
              have.join(" | ") +
              ")",
          );
        }
        picked.push(o);
      });
      focusEl(el);
      if (el.multiple)
        for (var m = 0; m < el.options.length; m++)
          el.options[m].selected = picked.indexOf(el.options[m]) >= 0;
      else {
        picked[0].selected = true;
        nativeSetValue(el, picked[0].value);
      }
      fire(el, "input", {});
      fire(el, "change", {});
      var vals = picked.map(function (o) {
        return o.value;
      });
      return {
        set: true,
        kind: el.multiple ? "multiselect" : "select",
        value: el.multiple ? vals : vals[0],
        label: picked.map(function (o) {
          return clip(o.label || o.text, 60);
        }),
      };
    }
    if (
      ty === "checkbox" ||
      ty === "radio" ||
      role === "checkbox" ||
      role === "switch" ||
      role === "radio"
    ) {
      var isRadio = ty === "radio" || role === "radio";
      var native = t === "input";
      var group = null;
      var tgt = el;
      if (
        isRadio &&
        native &&
        typeof val === "string" &&
        !/^(true|false|on|off|yes|no|1|0|checked|unchecked)$/i.test(val.trim()) &&
        el.name
      ) {
        // value names an option of the radio group (by value or label): pick that radio.
        var radios = (el.form || document).querySelectorAll(
          'input[type=radio][name="' + String(el.name).replace(/"/g, '\\"') + '"]',
        );
        for (var r = 0; r < radios.length; r++) {
          if (
            radios[r].value === val ||
            squash(controlLabel(radios[r])).toLowerCase() === squash(val).toLowerCase()
          ) {
            group = radios[r];
            break;
          }
        }
        if (!group)
          throw new Fail(
            "no_element",
            "no radio button in this group has the value or label " + JSON.stringify(val),
          );
        tgt = group;
        val = true;
      }
      var want = truthy(val);
      var cur = native ? !!tgt.checked : tgt.getAttribute("aria-checked") === "true";
      if (isRadio && !want)
        throw new Fail(
          "invalid",
          "a radio button cannot be unchecked: set another radio button of the group instead",
        );
      if (cur !== want) {
        focusEl(tgt);
        if (typeof tgt.click === "function") tgt.click();
        else clickEl(tgt, 0, 0, "left", false);
      }
      var now = native ? !!tgt.checked : tgt.getAttribute("aria-checked") === "true";
      return {
        set: now === want,
        kind: isRadio ? "radio" : "checkbox",
        checked: now,
        ref: refOf(tgt),
      };
    }
    if (ty === "file")
      throw new Fail("invalid", "a file input takes files: use chrome_act kind=upload");
    if (
      isTextControl(el) ||
      ty === "range" ||
      ty === "color" ||
      ty === "date" ||
      ty === "time" ||
      ty === "datetime-local" ||
      ty === "month" ||
      ty === "week" ||
      ty === "number"
    ) {
      if (el.readOnly) throw new Fail("invalid", "the field is read-only");
      var str = Array.isArray(val) ? val.join(",") : String(val);
      focusEl(el);
      fire(el, "beforeinput", { inputType: "insertReplacementText", data: str });
      nativeSetValue(el, str);
      fire(el, "input", { inputType: "insertReplacementText", data: str });
      fire(el, "change", {});
      var sec = secretKind(el);
      var res = {
        set: true,
        kind: ty === "textarea" ? "textarea" : ty,
        value: sec ? "••••" : clip(el.value, 200),
      };
      if (String(el.value) !== str && !(ty === "number" && Number(el.value) === Number(str))) {
        res.set = false;
        res.note =
          "the browser did not accept that value for a " +
          ty +
          " field" +
          (/date|time|month|week/.test(ty)
            ? " (formats: date 2026-11-23, time 14:30, datetime-local 2026-11-23T14:30, month 2026-11, week 2026-W47)"
            : ty === "color"
              ? " (use #rrggbb)"
              : "");
      }
      return res;
    }
    if (isEditable(el)) {
      el.focus();
      clearEl(el);
      caretToEnd(el);
      insertText(el, String(val));
      fire(el, "change", {});
      return {
        set: true,
        kind: "editable",
        value: clip(el.innerText != null ? el.innerText : el.textContent, 200),
      };
    }
    throw new Fail(
      "invalid",
      "the element (<" +
        t +
        (role ? " role=" + role : "") +
        ">) is not a form control: click it with chrome_act kind=click, or type into a field",
    );
  }

  // ------------------------------------------------------------------ v2: storage
  function storage(a) {
    var kind = String(a.kind || "local");
    var limit = Number(a.limit) > 0 ? Math.min(Math.floor(Number(a.limit)), 300) : 100;
    var keys = Array.isArray(a.keys) ? a.keys.map(String) : null;
    if (kind === "cookies") {
      var names = [];
      String(document.cookie || "")
        .split(";")
        .forEach(function (p) {
          var nm = p.split("=")[0].trim();
          if (nm) names.push({ name: nm, value_length: p.length - p.indexOf("=") - 1 });
        });
      return {
        kind: kind,
        count: names.length,
        entries: names.slice(0, limit),
        note: "names only (values are never read); HttpOnly cookies are invisible to pages",
      };
    }
    var st;
    try {
      st = kind === "session" ? root.sessionStorage : root.localStorage;
    } catch (e) {
      throw new Fail("not_allowed", "this page does not allow reading " + kind + " storage");
    }
    var entries = [];
    var n = st.length;
    for (var i = 0; i < n && entries.length < limit; i++) {
      var k = st.key(i);
      if (keys && keys.indexOf(k) < 0) continue;
      var v = String(st.getItem(k) == null ? "" : st.getItem(k));
      var hidden = SECRET_KEY.test(k) || /^eyJ[A-Za-z0-9_-]{8,}\./.test(v);
      entries.push({ key: k, value: hidden ? "[hidden]" : clip(v, 300), length: v.length });
    }
    return { kind: kind, count: n, shown: entries.length, entries: entries };
  }

  // ------------------------------------------------------------------ v2: drag, upload
  function pointOf(spec) {
    if (spec && (spec.ref != null || spec.selector)) {
      var el = target(spec, false);
      scrollIntoViewIfNeeded(el);
      var c = centerOf(el);
      return { el: el, x: c.x, y: c.y };
    }
    if (spec && typeof spec.x === "number" && typeof spec.y === "number") {
      var e2 = deepElementFromPoint(spec.x, spec.y);
      if (!e2) throw new Fail("no_element", "nothing at " + spec.x + "," + spec.y);
      return { el: e2, x: spec.x, y: spec.y };
    }
    throw new Fail("invalid", "drag needs from and to as {ref}, {selector} or {x,y}");
  }

  function drag(a) {
    var from = pointOf(a.from);
    var to;
    if (a.to) to = pointOf(a.to);
    else if (typeof a.dx === "number" || typeof a.dy === "number") {
      var tx = from.x + (a.dx || 0);
      var ty = from.y + (a.dy || 0);
      to = { el: deepElementFromPoint(tx, ty) || from.el, x: tx, y: ty };
    } else throw new Fail("invalid", "pass to, or dx / dy");
    var steps = Math.max(2, Math.min(Number(a.steps) || 8, 40));
    var base = function (x, y, buttons) {
      return { clientX: x, clientY: y, view: root, button: 0, buttons: buttons };
    };
    var ptr = function (x, y, buttons) {
      return Object.assign(
        { pointerId: 1, pointerType: "mouse", isPrimary: true },
        base(x, y, buttons),
      );
    };
    var dt = null;
    try {
      dt = new DataTransfer();
    } catch (e) {
      dt = null;
    }
    var src = from.el;
    // A range slider moves with the pointer position, not with synthetic events.
    if (tagOf(src) === "input" && (src.getAttribute("type") || "").toLowerCase() === "range") {
      var rr = src.getBoundingClientRect();
      var mn = Number(src.min || 0);
      var mx = Number(src.max || 100);
      var frac = Math.max(0, Math.min(1, (to.x - rr.left) / (rr.width || 1)));
      nativeSetValue(src, String(mn + frac * (mx - mn)));
      fire(src, "input", {});
      fire(src, "change", {});
      return { dragged: true, mode: "range", value: src.value };
    }
    fire(src, "pointerdown", ptr(from.x, from.y, 1));
    fire(src, "mousedown", base(from.x, from.y, 1));
    var draggable = src.closest && src.closest("[draggable=true]");
    var dragSrc = draggable || src;
    var native = !!draggable && !!dt;
    if (native) {
      var started = dragSrc.dispatchEvent(
        new DragEvent("dragstart", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: from.x,
          clientY: from.y,
          dataTransfer: dt,
        }),
      );
      native = started;
    }
    var lastEl = src;
    for (var i = 1; i <= steps; i++) {
      var px = from.x + ((to.x - from.x) * i) / steps;
      var py = from.y + ((to.y - from.y) * i) / steps;
      var under = i === steps ? to.el : deepElementFromPoint(px, py) || lastEl;
      fire(under, "pointermove", ptr(px, py, 1));
      fire(under, "mousemove", base(px, py, 1));
      if (native && dt) {
        if (under !== lastEl)
          under.dispatchEvent(
            new DragEvent("dragenter", {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: px,
              clientY: py,
              dataTransfer: dt,
            }),
          );
        under.dispatchEvent(
          new DragEvent("dragover", {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: px,
            clientY: py,
            dataTransfer: dt,
          }),
        );
      }
      lastEl = under;
    }
    if (native && dt) {
      to.el.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: to.x,
          clientY: to.y,
          dataTransfer: dt,
        }),
      );
      dragSrc.dispatchEvent(
        new DragEvent("dragend", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: to.x,
          clientY: to.y,
          dataTransfer: dt,
        }),
      );
    }
    fire(to.el, "pointerup", ptr(to.x, to.y, 0));
    fire(to.el, "mouseup", base(to.x, to.y, 0));
    return {
      dragged: true,
      mode: native ? "html5" : "pointer",
      from: describeEl(src),
      to: describeEl(to.el),
    };
  }

  var uploads = {};

  function b64ToBytes(b64) {
    var bin = atob(String(b64));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function put_file(a) {
    var id = String(a.id || "");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw new Fail("invalid", "id is required");
    var u = uploads[id];
    if (!u || a.index === 0)
      u = uploads[id] = {
        name: String(a.name || "file"),
        mime: String(a.mime || "application/octet-stream"),
        parts: [],
        total: Number(a.total) || 1,
        size: 0,
      };
    var bytes = b64ToBytes(a.data_b64 || "");
    u.parts[Number(a.index) || 0] = bytes;
    u.size += bytes.length;
    if (u.size > 12 * 1024 * 1024) {
      delete uploads[id];
      throw new Fail("invalid", "file is too large (max 12 MB)");
    }
    var got = 0;
    for (var i = 0; i < u.total; i++) if (u.parts[i]) got++;
    return { id: id, received: got, total: u.total, complete: got === u.total };
  }

  function makeFiles(a) {
    var files = [];
    var list = Array.isArray(a.files) ? a.files : [];
    list.forEach(function (f) {
      if (f && f.id && uploads[f.id]) {
        var u = uploads[f.id];
        files.push(new File(u.parts, f.name || u.name, { type: f.mime || u.mime }));
        delete uploads[f.id];
      } else if (f && f.data_b64 != null) {
        files.push(
          new File([b64ToBytes(f.data_b64)], String(f.name || "file"), {
            type: String(f.mime || "application/octet-stream"),
          }),
        );
      } else throw new Fail("invalid", "each file needs data_b64 or an uploaded id");
    });
    if (!files.length) throw new Fail("invalid", "no files");
    return files;
  }

  function fileInputFor(el) {
    if (tagOf(el) === "input" && (el.getAttribute("type") || "").toLowerCase() === "file")
      return el;
    if (tagOf(el) === "label" && el.control && el.control.type === "file") return el.control;
    var inner = el.querySelector && el.querySelector("input[type=file]");
    if (inner) return inner;
    var scope = el.closest ? el.closest("form,[role=dialog]") : null;
    var near = scope && scope.querySelector && scope.querySelector("input[type=file]");
    return near || null;
  }

  function upload(a) {
    try {
      return uploadFiles(a);
    } finally {
      // Chunks of a failed upload would otherwise stay in memory for the life of the page.
      (Array.isArray(a.files) ? a.files : []).forEach(function (f) {
        if (f && f.id) delete uploads[f.id];
      });
    }
  }

  function uploadFiles(a) {
    var el;
    if (a.ref == null && !a.selector && typeof a.x === "number" && typeof a.y === "number") {
      el = deepElementFromPoint(a.x, a.y); // v4: a drop target by coordinates
      if (!el) throw new Fail("no_element", "nothing at " + a.x + "," + a.y);
    } else el = target(a, false);
    var files = makeFiles(a);
    var input = fileInputFor(el);
    var dt = new DataTransfer();
    files.forEach(function (f) {
      dt.items.add(f);
    });
    if (input) {
      if (input.disabled) throw new Fail("invalid", "the file input is disabled");
      if (!input.multiple && files.length > 1)
        throw new Fail("invalid", "this input takes one file");
      input.files = dt.files;
      fire(input, "input", {});
      fire(input, "change", {});
      return {
        uploaded: files.map(function (f) {
          return { name: f.name, size: f.size, type: f.type };
        }),
        via: "input",
        target: describeEl(input),
      };
    }
    // A drop zone: the drag events a file drop produces.
    var c = centerOf(el);
    ["dragenter", "dragover", "drop"].forEach(function (t) {
      el.dispatchEvent(
        new DragEvent(t, {
          bubbles: true,
          cancelable: true,
          composed: true,
          clientX: c.x,
          clientY: c.y,
          dataTransfer: dt,
        }),
      );
    });
    return {
      uploaded: files.map(function (f) {
        return { name: f.name, size: f.size, type: f.type };
      }),
      via: "drop",
      target: describeEl(el),
    };
  }

  // ------------------------------------------------------------------ v2: frames
  var FRAME_KEY = "k" + Math.random().toString(36).slice(2, 10);
  var pongWait = null;

  function onMessage(ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== "object" || d.__vixi !== 1) return;
    // Only the embedding page's agent asks: any other window (a sibling or nested frame) gets no key to replay.
    if (d.t === "ping" && ev.source && ev.source === root.parent && root.parent !== root) {
      try {
        ev.source.postMessage({ __vixi: 1, t: "pong", nonce: d.nonce, key: FRAME_KEY }, "*");
      } catch (e) {
        /* the parent went away */
      }
    } else if (d.t === "pong" && pongWait && d.nonce === pongWait.nonce) {
      pongWait.got.push({ win: ev.source, key: d.key });
    }
  }
  root.addEventListener("message", onMessage, true);

  function frames(raw) {
    var a = parseArgs(raw);
    var list;
    try {
      list = deepAll("iframe,frame");
    } catch (e) {
      list = [];
    }
    var nonce = Math.random().toString(36).slice(2);
    pongWait = { nonce: nonce, got: [] };
    list.forEach(function (f) {
      try {
        if (f.contentWindow)
          f.contentWindow.postMessage({ __vixi: 1, t: "ping", nonce: nonce }, "*");
      } catch (e) {
        /* cross-origin postMessage never throws; a detached frame might */
      }
    });
    var describe = function () {
      var got = pongWait ? pongWait.got : [];
      return out({
        key: FRAME_KEY,
        url: location.href,
        title: document.title,
        top: root === root.top,
        children: list.map(function (f) {
          var r = f.getBoundingClientRect();
          var cs = styleOf(f);
          var padL = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
          var padT = cs ? parseFloat(cs.paddingTop) || 0 : 0;
          var hit = null;
          for (var i = 0; i < got.length; i++) if (got[i].win === f.contentWindow) hit = got[i];
          return {
            key: hit ? hit.key : null,
            ref: refOf(f),
            src: f.getAttribute("src") || "",
            name: f.getAttribute("name") || "",
            title: f.getAttribute("title") || "",
            x: r.left + (f.clientLeft || 0) + padL,
            y: r.top + (f.clientTop || 0) + padT,
            width: f.clientWidth,
            height: f.clientHeight,
            hidden: isHidden(f, cs) || (r.width === 0 && r.height === 0),
          };
        }),
      });
    };
    return new Promise(function (resolveP) {
      if (!list.length) {
        pongWait = null;
        resolveP(describe());
        return;
      }
      var waited = 0;
      var tick = function () {
        waited += 20;
        if (
          (pongWait && pongWait.got.length >= list.length) ||
          waited >= (Number(a.wait_ms) || 160)
        ) {
          var res = describe();
          pongWait = null;
          resolveP(res);
        } else setTimeout(tick, 20);
      };
      setTimeout(tick, 20);
    });
  }

  // ------------------------------------------------------------------ v2: the user's own input (shared control)
  var act = { n: 0, kinds: {}, ts: 0, target: "", busyUntil: 0 };
  var ACT_EVENTS = ["pointerdown", "keydown", "input", "wheel", "dragstart", "drop"];
  function onUser(e) {
    if (!e.isTrusted || Date.now() < act.busyUntil) return;
    // The Vixi indicator's own buttons are the user using Vixi, not the user changing the page.
    if (e.target && e.target.hasAttribute && e.target.hasAttribute("data-vixi-overlay")) return;
    act.n++;
    act.kinds[e.type] = (act.kinds[e.type] || 0) + 1;
    act.ts = Date.now();
    try {
      act.target = describeEl(e.target);
    } catch (err) {
      /* ignore */
    }
  }
  ACT_EVENTS.forEach(function (t) {
    root.addEventListener(t, onUser, { capture: true, passive: true });
  });

  function busy(a) {
    // Up to 10 minutes: a slow draw runs this long, and the caller always ends it with a short busy() when done.
    var ms = a.ms != null && Number(a.ms) >= 0 ? Math.min(Number(a.ms), 600000) : 1500;
    act.busyUntil = Date.now() + ms;
    return { ok: true };
  }

  function activity(a) {
    var r = {
      changed: act.n > 0,
      count: act.n,
      kinds: act.kinds,
      last_target: act.target,
      age_ms: act.ts ? Date.now() - act.ts : null,
      url: location.href,
      title: document.title,
    };
    if (a.reset !== false) {
      act.n = 0;
      act.kinds = {};
    }
    return r;
  }

  root.__vixiAgentCleanup = function () {
    root.removeEventListener("message", onMessage, true);
    ACT_EVENTS.forEach(function (t) {
      root.removeEventListener(t, onUser, { capture: true });
    });
  };

  function found(a) {
    if (a.selector) {
      var el = deepQuery(String(a.selector));
      if (!el) return false;
      return !isHidden(el, styleOf(el));
    }
    if (a.text != null && a.text !== "") {
      var needle = squash(a.text).toLowerCase();
      return squash(pageText()).toLowerCase().indexOf(needle) >= 0;
    }
    throw new Fail("invalid", "pass text, selector or ms");
  }

  function check(a) {
    return { found: found(a) };
  }

  function wait(raw) {
    var a = parseArgs(raw);
    var started = Date.now();
    var timeout = Number(a.timeout_ms) > 0 ? Number(a.timeout_ms) : 10000;
    return new Promise(function (resolveP) {
      if (a.text == null && !a.selector) {
        var ms = Math.max(0, Math.min(Number(a.ms) || 0, 60000));
        setTimeout(function () {
          resolveP(out({ found: true, waited_ms: Date.now() - started }));
        }, ms);
        return;
      }
      var tick = function () {
        var ok;
        try {
          ok = found(a);
        } catch (e) {
          resolveP(out({ error: { code: e.code || "invalid", message: e.message || String(e) } }));
          return;
        }
        var waited = Date.now() - started;
        if (ok || waited >= timeout) {
          resolveP(out({ found: ok, waited_ms: waited }));
          return;
        }
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  function info() {
    var ws = windowScroll();
    var f = deepActive();
    return {
      url: location.href,
      title: document.title,
      ready_state: document.readyState,
      scroll_y: ws.y,
      scroll_height: ws.h,
      viewport: { width: ws.cw, height: ws.ch },
      focused: f && f !== document.body && f !== document.documentElement ? describeEl(f) : "",
      frame_key: FRAME_KEY,
      top: root === root.top,
    };
  }

  var agent = {
    version: VERSION,
    info: api(info),
    snapshot: api(snapshot),
    text: api(text),
    resolve: api(resolve),
    focus: api(focus),
    click: api(click),
    type: api(type),
    press: api(press),
    select: api(select),
    scroll: api(scroll),
    check: api(check),
    wait: wait,
    dom: api(dom),
    hover: api(hover),
    hover_info: api(hover_info),
    at: api(at),
    find: api(find),
    form_input: api(form_input),
    storage: api(storage),
    drag: api(drag),
    put_file: api(put_file),
    upload: api(upload),
    frames: frames,
    busy: api(busy),
    activity: api(activity),
  };
  try {
    Object.defineProperty(root, "__vixiAgent", {
      value: agent,
      configurable: true,
      enumerable: false,
      writable: false,
    });
  } catch (e) {
    root.__vixiAgent = agent;
  }
  return VERSION;
})();
