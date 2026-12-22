/*
 * Vixi page agent: reads and acts on the page from inside it. Plain JS, no imports, no build step.
 *
 * Injected with chrome.scripting.executeScript({files: ["page/agent.js"]}) into every frame's ISOLATED world, then called
 * with executeScript({func}) in the same world. Installing is idempotent: running the file again keeps the existing agent
 * (and its refs) unless VERSION differs. Bump VERSION, and AGENT_VERSION in background/tools/page.ts, with any change here.
 *
 * Calling convention: every function in `agent` (end of file) takes ONE argument, a JSON string or a plain object, and
 * returns a JSON STRING (frames() returns a Promise of one). Failures never throw; they return
 * {"error": {"code", "message"}} with the codes of docs/PROTOCOL.md.
 *
 * Elements are addressed by {ref} (from a snapshot; stable for the life of the page), {selector}, {name, role, near} (the
 * words on it, as a person would say it) or viewport {x, y}.
 * Trusted input comes from the debugger; the synthetic click / type / press / hover / drag here are the fallback for a tab
 * whose debugger another program holds.
 *
 *   snapshot, text, dom, find      read the page: an outline with [ref=eN] handles, readable text, one element, a search
 *   resolve, reveal, state, focus, at   where to click an element and whether it can be, what is under a point
 *   click, type, press, hover, scroll, drag, form_input, put_file + upload      act
 *   check                          is this text or selector on the page
 *   frames                         the handshake that gives iframe contents refs (background/tools/frames.ts)
 *   busy, activity                 tell the user's own input from the agent's, to report "the user changed the page"
 *   scripted, focused              for the cursor: where an agent's own script clicks, where the keyboard's input goes
 *   top                            scrolls to the top for a picture of the whole page, and back
 */
(function () {
  "use strict";
  var VERSION = "19";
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
      .replace(/\u200b/g, "") // where a long word may break, or what keeps an empty label open
      .replace(/\s+/g, " ")
      .trim();
  }

  /** Its textContent without what is in text fields: that is their value, and may be a secret. */
  function textIn(el) {
    if (tagOf(el) === "textarea") return "";
    if (!el.querySelector("textarea")) return el.textContent || "";
    var s = "";
    var walk = document.createTreeWalker(el, 4, null);
    for (var n = walk.nextNode(); n; n = walk.nextNode())
      if (!n.parentElement || tagOf(n.parentElement) !== "textarea") s += n.nodeValue;
    return s;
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

  var hasLayout = false;
  /** False in a document that is not laid out: only just begun, or without a renderer (tests). */
  function layoutAvailable() {
    if (!hasLayout) {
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

  /** Whether the page draws the element at all (it may still be scrolled away or covered). */
  function isRendered(el) {
    var st = styleOf(el);
    if (st && (st.display === "none" || /^(hidden|collapse)$/.test(st.visibility))) return false;
    return !layoutAvailable() || el.getClientRects().length > 0;
  }

  /** The first match that is on the page; when none is, the first match. */
  function deepQuery(selector) {
    var list;
    try {
      list = document.querySelectorAll(selector);
    } catch (e) {
      throw new Fail("invalid", "bad selector: " + selector);
    }
    for (var k = 0; k < list.length; k++) if (isRendered(list[k])) return list[k];
    if (list.length) return list[0];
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

  /**
   * Element for {ref}, {selector} or {name}, whichever is given first and still on the page; with `allowFocused`, falls back to
   * the focused element. `prefix`: how the caller writes the refs of this frame, for the messages.
   */
  function target(a, allowFocused) {
    if (a.ref != null && a.ref !== "") {
      var el = byRef(a.ref);
      if (el) return el;
      if (!a.selector && !a.name)
        throw new Fail(
          "no_element",
          "no element with ref " + a.ref + ": the page replaced it (take a new snapshot)",
        );
    }
    if (a.selector) {
      var s = deepQuery(String(a.selector));
      if (!s) throw new Fail("no_element", "no element matches " + a.selector);
      return s;
    }
    if (a.name) return byName(a);
    if (allowFocused) {
      var f = deepActive();
      if (f && f !== document.body && f !== document.documentElement) return f;
      throw new Fail("no_element", "no element is focused; pass ref or selector");
    }
    throw new Fail("invalid", "pass ref, selector or name");
  }

  function textOfIds(el, ids) {
    var rootNode = el.getRootNode ? el.getRootNode() : document;
    var parts = [];
    String(ids)
      .split(/\s+/)
      .forEach(function (id) {
        if (!id) return;
        var n = rootNode.getElementById ? rootNode.getElementById(id) : document.getElementById(id);
        if (n) parts.push(textIn(n));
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

  /** `without`: an element whose text is left out. */
  function contentName(el, without) {
    var v = el.getAttribute("aria-label");
    if (v && squash(v)) return squash(v);
    v = el.getAttribute("aria-labelledby");
    if (v) {
      var t = textOfIds(el, v);
      if (t) return t;
    }
    if (tagOf(el) === "textarea") return ""; // what is in it is its value
    var s = "";
    // Inline elements are part of the word around them ("So<u>r</u>t range"); anything laid out as a box starts a new one.
    var descend = function (c) {
      if (c === without) return;
      var display = (styleOf(c) || {}).display;
      if (display === "none") return; // nobody sees it (a menu's shortcut letter, say)
      var gap = tagOf(c) === "br" || display !== "inline" ? " " : "";
      s += gap;
      walk((c.shadowRoot || c).childNodes);
      s += gap;
    };
    var walk = function (nodes) {
      for (var i = 0; i < nodes.length && s.length <= 200; i++) {
        var c = nodes[i];
        if (c.nodeType === 3) s += c.nodeValue;
        else if (c.nodeType === 1) {
          var tg = tagOf(c);
          if (tg === "script" || tg === "style" || tg === "template" || FIELD.test(tg)) continue;
          if (c.getAttribute("aria-hidden") === "true") continue;
          if (tg === "slot" && c.assignedNodes) {
            var an = c.assignedNodes({ flatten: true });
            if (an.length) {
              walk(an);
              continue;
            }
          }
          if (tg === "img") s += " " + (c.getAttribute("alt") || "") + " ";
          else if (tg === "svg")
            s +=
              " " +
              (c.getAttribute("aria-label") || (c.querySelector("title") || {}).textContent || "") +
              " ";
          else descend(c);
        }
      }
    };
    walk((el.shadowRoot || el).childNodes);
    s = squash(s);
    if (s) return s;
    v = el.getAttribute("title");
    if (v) return squash(v);
    // What a field holds is not its name, and may be a secret; what a button says is.
    return tagOf(el) === "input" && BUTTON_INPUTS[el.type]
      ? squash(el.value || el.getAttribute("value"))
      : "";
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
  var FIELD = /^(input|select|textarea)$/;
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
    if (role === "group" && (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby")))
      return { role: "group", kind: "landmark" };
    if (LANDMARKS[t]) return { role: LANDMARKS[t], kind: "landmark" };
    if (t === "header" && !el.closest("article,section,main,aside,nav"))
      return { role: "banner", kind: "landmark" };
    if (t === "footer" && !el.closest("article,section,main,aside,nav"))
      return { role: "contentinfo", kind: "landmark" };
    if (t === "section" && (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby")))
      return { role: "region", kind: "landmark" };
    if (t === "table") return { role: "table", kind: "landmark" };
    // What a canvas shows is not in the DOM: say where it is, for a screenshot and coordinates to take over.
    if (t === "canvas") {
      var box = el.getBoundingClientRect();
      if (box.width >= 64 && box.height >= 64) return { role: "canvas", kind: "action" };
    }
    // The entries of a menu whose author gave only the menu itself a role.
    if (t === "li" && !role && !el.querySelector("li,a,button") && el.closest("[role=menuitem]"))
      return /\S/.test(el.textContent) ? { role: "menuitem", kind: "action" } : null;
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
    if (
      el.hasAttribute("title") &&
      el.getAttribute("class") &&
      el.childElementCount <= 3 &&
      likeSiblings(el) >= 2
    )
      return { role: "clickable", kind: "action", soft: true };
    return null;
  }

  function likeSiblings(el) {
    var n = 0;
    var p = el.parentElement;
    if (!p || p.childElementCount > 200) return 0;
    for (var c = p.firstElementChild; c && n < 2; c = c.nextElementSibling)
      if (
        c !== el &&
        c.getAttribute("class") === el.getAttribute("class") &&
        c.hasAttribute("title")
      )
        n++;
    return n;
  }

  /**
   * The open list inside a menu or tree item (a submenu, a folder's files). Its entries are targets of their own: they
   * get their own lines and are not part of the item's name.
   */
  function itemList(el, role) {
    if (!/^(menuitem|menuitemcheckbox|menuitemradio|treeitem)$/.test(role)) return null;
    var list = el.querySelector("[role=menu],[role=group],ul,ol");
    return list && !isHidden(list, styleOf(list)) && !zeroSize(list) ? list : null;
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
    } else if (role === "canvas") {
      name = squash(el.getAttribute("aria-label") || "");
      var cb = el.getBoundingClientRect();
      var size = Math.round(cb.width) + "x" + Math.round(cb.height);
      // In a frame these would be the frame's own coordinates, not the page's.
      bits.push(
        root.top === root ? size + " at " + Math.round(cb.x) + "," + Math.round(cb.y) : size,
      );
    } else {
      name = contentName(el, itemList(el, role));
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
    this.interactive = false; // only lines that carry a [ref=...]
    this.maxDepth = null; // nothing nested deeper than this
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
        var list = itemList(n, c.role);
        if (list) {
          walkActionsOnly(snap, n, depth + 1, list);
          walk(snap, list, depth + 1, false, noText);
          snap.flush();
          continue;
        }
        if (c.role === "option" || c.role === "menuitem") continue;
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
        var label = partName(n);
        var scrolls = scrollBox(n, st);
        snap.push(
          depth,
          "- " +
            c.role +
            (label ? " " + q(clip(label, 80)) : "") +
            // A part of the page with a name of its own is one to read alone, or to drop something on.
            (label || scrolls ? " [ref=" + refOf(n) + "]" : "") +
            (scrolls ? " scrollable " + scrollInfo(n) : ""),
        );
        walk(snap, n, depth + 1, pointerCtx);
        snap.flush();
      }
    }
  }

  function walkActionsOnly(snap, parent, depth, without) {
    var kids = childrenOf(parent);
    for (var i = 0; i < kids.length; i++) {
      var n = kids[i];
      if (n.nodeType !== 1 || n === without) continue;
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
        var list = itemList(n, c.role);
        if (list) walkActionsOnly(snap, list, depth + 1);
      } else walkActionsOnly(snap, n, depth, without);
    }
  }

  /** The name its author gave a part of the page: a region, a group, a form, a table. */
  function partName(el) {
    var by = el.getAttribute("aria-labelledby");
    return el.getAttribute("aria-label") || (by ? textOfIds(el, by) : "");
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
      document.getElementsByTagName("iframe").length +
      document.getElementsByTagName("frame").length;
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
            if (SKIP[tagOf(c)] || tagOf(c) === "textarea" || isHidden(c, styleOf(c))) continue;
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
    if ((a.ref != null && a.ref !== "") || a.selector) {
      var of = target(a, false);
      t = secretKind(of) ? "[hidden]" : elementText(of);
    } else if (a.main) {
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
    var p = pageOf(t, off, max);
    var r = {
      url: location.href,
      title: document.title,
      text: p.part,
      truncated: p.truncated,
      total_chars: total,
      iframes: frameCount(),
    };
    if (p.truncated) r.next_offset = p.next;
    if (a.main) r.main = mainTag || "page";
    return r;
  }

  // ------------------------------------------------------------------ geometry
  /** Its middle lies outside a pane that it scrolls in: within the window, and still not on the screen. */
  function scrolledAway(el, r) {
    var x = r.left + r.width / 2;
    var y = r.top + r.height / 2;
    for (var p = el; p && p !== document.body && p !== document.documentElement;) {
      var s = getComputedStyle(p);
      if (p !== el && /auto|scroll|hidden/.test(s.overflowX + s.overflowY)) {
        var b = p.getBoundingClientRect();
        if (x < b.left || x > b.right || y < b.top || y > b.bottom) return true;
      }
      if (s.position === "fixed") return false; // no pane around it clips it
      p = p.assignedSlot || p.parentElement || (p.getRootNode() && p.getRootNode().host);
    }
    return false;
  }

  function scrollIntoViewIfNeeded(el) {
    if (!layoutAvailable()) return;
    var r = el.getBoundingClientRect();
    var vw = root.innerWidth || document.documentElement.clientWidth;
    var vh = root.innerHeight || document.documentElement.clientHeight;
    if (r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw && !scrolledAway(el, r))
      return;
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch (e) {
      el.scrollIntoView();
    }
  }

  /**
   * Scrolls so that a point in the iframe `ref` can be seen, unless it can be already. `x`, `y`: where it is now; answers where
   * it is then. The iframe itself may be taller than the window.
   */
  function reveal(a) {
    var el = target(a, false);
    var r = el.getBoundingClientRect();
    var at = { x: a.x - r.left, y: a.y - r.top };
    var place = function () {
      var now = el.getBoundingClientRect();
      return { x: round(now.left + at.x), y: round(now.top + at.y) };
    };
    var v = viewport();
    var top = place();
    if (deepElementFromPoint(top.x, top.y) === el) return top;
    var bring = function (pane, box) {
      var p = place();
      pane.scrollBy({
        left: p.x < box.left || p.x > box.right ? p.x - (box.left + box.right) / 2 : 0,
        top: p.y - (box.top + box.bottom) / 2,
        behavior: "instant",
      });
    };
    for (var n = around(el); n && n !== document.documentElement; n = around(n))
      if (isScrollableStyle(styleOf(n))) bring(n, n.getBoundingClientRect());
    bring(root, { left: 0, top: 0, right: v.w, bottom: v.h });
    return place();
  }

  function viewport() {
    return {
      w: root.innerWidth || document.documentElement.clientWidth,
      h: root.innerHeight || document.documentElement.clientHeight,
    };
  }

  function round(n) {
    return Math.round(n * 100) / 100;
  }

  function centerOf(el) {
    var r = el.getBoundingClientRect();
    var v = viewport();
    var l = Math.max(r.left, 0);
    var t = Math.max(r.top, 0);
    var rr = Math.min(r.right, v.w);
    var b = Math.min(r.bottom, v.h);
    var inView = rr > l && b > t;
    return {
      x: round(inView ? (l + rr) / 2 : r.left + r.width / 2),
      y: round(inView ? (t + b) / 2 : r.top + r.height / 2),
      width: r.width,
      height: r.height,
      in_viewport: inView,
    };
  }

  function deepElementFromPoint(x, y) {
    var el = document.elementFromPoint(x, y);
    // Vixi's own bar lets Vixi's clicks through: what counts is what lies under it.
    if (el && el.hasAttribute("data-vixi-overlay")) el = document.elementsFromPoint(x, y)[1];
    while (el && el.shadowRoot) {
      var inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function contains(a, b) {
    // a contains b as they are drawn: across shadow boundaries, and with b in the slot that shows it.
    while (b) {
      if (a === b) return true;
      b = b.assignedSlot || b.parentNode || b.host;
    }
    return false;
  }

  /** The element around `el`, out of a shadow root too. */
  function around(el) {
    return el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
  }

  /** `el.closest(selector)`, out of shadow roots too. */
  function closestOut(el, selector) {
    for (var n = el; n; n = n.getRootNode().host) {
      var hit = n.closest(selector);
      if (hit) return hit;
    }
    return null;
  }

  // ------------------------------------------------------------------ where a click on an element has to land
  /** The nearest element, `el` included, that a click is for: a button, a link, a label, a menu item … */
  function clickableAround(el) {
    for (var n = el; n; n = around(n)) {
      if (
        /^(a|button|summary|label|input|select|textarea|option)$/.test(tagOf(n)) ||
        n.hasAttribute("onclick") ||
        ACTION_ROLES[n.getAttribute("role")]
      )
        return n;
    }
    return null;
  }

  function isToggle(el) {
    return (
      (tagOf(el) === "input" && /^(checkbox|radio)$/i.test(el.type)) ||
      /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(el.getAttribute("role") || "")
    );
  }

  /** The control drawn around a text input: the smallest box that holds `other` too and is no higher than a field. */
  function drawnAround(el, other) {
    if (tagOf(el) !== "input" || !isTextControl(el)) return null;
    for (var box = el.parentElement, i = 0; box && i < 5; box = box.parentElement, i++) {
      var r = box.getBoundingClientRect();
      if (r.height > 80 || box.querySelectorAll("input,select,textarea").length > 1) return null;
      if (r.width >= 4 && r.height >= 4 && (!other || contains(box, other)))
        return isShown(box) ? box : null;
    }
    return null;
  }

  /** An input that is a dot itself: a list whose value is drawn beside it. */
  function isDot(el) {
    var r = el.getBoundingClientRect();
    return r.width < 4 || r.height < 4;
  }

  /** Whether a click on `top` works on `el`: 2 for certain, 1 probably (nothing better was found), 0 no. */
  function reaches(el, top) {
    if (!top) return 0;
    var owner = clickableAround(top);
    // Something of its own inside el (the delete button of a row) takes the click.
    if (contains(el, top)) return owner && owner !== el && contains(el, owner) ? 1 : 2;
    if (owner && tagOf(owner) === "label" && owner.control === el) return 2;
    // el is a part of a button, and so is what lies on it.
    var whole = clickableAround(el);
    if (whole && whole !== el && whole === owner) return 2;
    if (drawnAround(el, top)) return 1; // its value or placeholder, drawn over the input
    // The drawn box or ripple of a styled checkbox, next to the real one in a small wrapper; not a panel over both.
    var p = el.parentElement;
    return isToggle(el) &&
      p &&
      p !== top &&
      p.childElementCount <= 4 &&
      contains(p, top) &&
      top.getBoundingClientRect().height <= 64
      ? 1
      : 0;
  }

  function isShown(el) {
    var r = el.getBoundingClientRect();
    return isRendered(el) && r.width > 0 && r.height > 0;
  }

  /** What stands for `el` on the screen: itself, the labels of a checkbox that is hidden behind them, what spills out of an empty box. */
  function shownParts(el) {
    var more = [];
    if (tagOf(el) === "input" && /^(checkbox|radio|file)$/i.test(el.type)) more = el.labels || [];
    else if (isDot(el) && drawnAround(el)) more = [drawnAround(el)];
    else if (!isShown(el)) more = el.children;
    return [el].concat(Array.prototype.slice.call(more, 0, 5)).filter(isShown);
  }

  /** Points of a box to try, best first: its middle, the middle of each line of a wrapped link, then a grid. */
  function pointsOf(el) {
    var v = viewport();
    var boxes = [el.getBoundingClientRect()].concat(
      Array.prototype.slice.call(el.getClientRects(), 0, 6),
    );
    var points = [];
    var add = function (r, fx, fy) {
      var l = Math.max(r.left, 0);
      var t = Math.max(r.top, 0);
      var w = Math.min(r.right, v.w) - l;
      var h = Math.min(r.bottom, v.h) - t;
      if (w > 0 && h > 0) points.push({ x: round(l + w * fx), y: round(t + h * fy) });
    };
    boxes.forEach(function (r) {
      add(r, 0.5, 0.5);
    });
    [0.15, 0.5, 0.85].forEach(function (fy) {
      [0.1, 0.3, 0.7, 0.9].forEach(function (fx) {
        add(boxes[0], fx, fy);
      });
    });
    return points;
  }

  /** The point where a click reaches `el`, or null and what is in the way. `middle`: its middle if that will do at all. */
  function clickPoint(el, parts, middle) {
    var second = null;
    var first = null;
    for (var i = 0; i < parts.length; i++) {
      var points = pointsOf(parts[i]);
      for (var k = 0; k < points.length; k++) {
        var top = deepElementFromPoint(points[k].x, points[k].y);
        var how = reaches(el, top);
        if (how === 2 || (how && middle)) return { at: points[k] };
        if (how === 1 && !second) second = points[k];
        if (!first) first = top;
      }
    }
    return { at: second, cover: first };
  }

  /** Why the element would not react to a click now: "disabled", "aria-disabled", or "". */
  function offReason(el) {
    var whole = clickableAround(el) || el;
    try {
      if (whole.matches(":disabled")) return "disabled";
    } catch (e) {
      if (whole.disabled) return "disabled";
    }
    return closestOut(el, "[aria-disabled=true]") ? "aria-disabled" : "";
  }

  var MOVES =
    /^(transform|translate|scale|rotate|top|left|right|bottom|inset.*|width|height|margin.*)$/;
  /** A menu or dialog still sliding in: what is under a point now will not be there in a moment. */
  function isMoving(el) {
    if (!document.getAnimations) return false;
    return document.getAnimations().some(function (an) {
      var fx = an.effect;
      if (an.playState !== "running" || !fx || !fx.target || !contains(fx.target, el)) return false;
      var t = fx.getComputedTiming();
      if (!isFinite(t.endTime) || t.endTime - (t.localTime || 0) > 1500) return false; // decoration that goes on
      return fx.getKeyframes().some(function (k) {
        return Object.keys(k).some(function (name) {
          return MOVES.test(name);
        });
      });
    });
  }

  function checkedState(el) {
    if (!isToggle(el)) return undefined;
    return tagOf(el) === "input" ? !!el.checked : el.getAttribute("aria-checked") === "true";
  }

  /** Where to click an element, and what keeps it from being clicked: hidden, covered, off or moving. */
  function resolve(a) {
    if (a.inner && root.top === root) throw new Fail("no_element", "asked of the frames only");
    var el = target(a, false);
    if (a.measure) return Object.assign({ tag: tagOf(el) }, centerOf(el));
    var layout = layoutAvailable();
    var parts = layout ? shownParts(el) : [el];
    var shown = parts[0] || el;
    // An input that stands for a drawn one is a dot somewhere near it: the drawn one is what has to be on the screen.
    if (parts.length > 1 && shown === el && isDot(el)) shown = parts[1];
    var place = function () {
      if (a.scroll !== false) scrollIntoViewIfNeeded(shown);
      return centerOf(shown);
    };
    var c = place();
    if (!c.in_viewport && shown === el && parts.length > 1) {
      shown = parts[1]; // the checkbox is parked off the page, its label is not
      c = place();
    }
    var spot = layout && parts.length ? clickPoint(el, parts, a.middle) : { at: null };
    var secret = secretKind(el);
    var res = {
      x: spot.at ? spot.at.x : c.x,
      y: spot.at ? spot.at.y : c.y,
      width: c.width,
      height: c.height,
      tag: tagOf(el),
      ref: refOf(el),
      in_viewport: c.in_viewport,
      covered: null,
      // For the AI cursor's label (never a value): the element's accessible name, and "password" / "hidden" for fields whose name stays out of it.
      name: secret === "hidden" ? "" : cursorName(el),
      secret: secret,
    };
    var off = offReason(el);
    if (layout && !parts.length) res.hidden = true;
    else if (layout && c.in_viewport && !spot.at) {
      if ((styleOf(clickableAround(el) || el) || {}).pointerEvents === "none") off = "no-pointer";
      else if (spot.cover) {
        res.covered = coverName(spot.cover);
        if (contains(spot.cover, el)) res.behind = true;
      }
    }
    if (off) res.off = off;
    if (layout && isMoving(el)) res.moving = true;
    var checked = checkedState(el);
    if (checked !== undefined) res.checked = checked;
    res.control = controlKind(el);
    if (el.getAttribute("aria-expanded") === "true" || el.getAttribute("role") === "listbox")
      res.open = true;
    if (a.want === "option" && el.getAttribute("aria-selected") === "true")
      res.chosen = closestOut(el, "[aria-multiselectable=true]") ? "sure" : "maybe";
    var is = a.name && !a.ref && !a.selector ? roleAndName(el) : null;
    if (is && plain(is.name) !== plain(a.name)) res.matched = is.role + " " + q(is.name);
    return res;
  }

  // The element that the next press of the button is for, and what that press was on when it was something else.
  var aimed = null;
  var pressedOn = "";
  /** Called with the pointer on the element `ref`: where it has to be now, if the page has moved. */
  function aim(a) {
    aimed = null;
    var res = resolve({ ref: a.ref, scroll: false });
    aimed = byRef(a.ref);
    if (
      aimed.matches("[role=combobox],[aria-haspopup]") &&
      aimed.getAttribute("aria-expanded") !== "true"
    )
      will_open({ ref: a.ref }); // the options may be asked for in a later call
    pressedOn = "";
    return res;
  }
  function onPress(e) {
    if (!e.isTrusted || !aimed) return;
    // The path is from before the page saw the press: it may have drawn the inside of a button anew since.
    var path = e.composedPath();
    if (path.indexOf(aimed) < 0 && path[0].nodeType === 1 && !reaches(aimed, path[0]))
      pressedOn = describeEl(path[0]);
    aimed = null;
  }
  /** What got the press instead of the element it was for; "" when it was that. */
  function landed() {
    aimed = null;
    return { on: pressedOn };
  }

  /** How a form control is filled in. */
  function controlKind(el) {
    var t = tagOf(el);
    if (isToggle(el)) return isRadio(el) ? "radio" : "checkbox";
    if (sectionsOf(el).length) return "sections";
    if (t === "select") return "select";
    if (t === "input" && el.type === "file") return "file";
    if (/^(range|color|date|time|datetime-local|month|week)$/.test(t === "input" ? el.type : ""))
      return "value";
    var suggests =
      el.getAttribute("role") === "combobox" ||
      /^(list|both)$/.test(el.getAttribute("aria-autocomplete") || "");
    if (isTextControl(el) && !el.readOnly) return suggests ? "suggest" : "text";
    if (isEditable(el)) return "text";
    return "list"; // a button or box that opens a list of options
  }

  /** The parts of a date or time field that is made of them: month, day, year. */
  function sectionsOf(el) {
    return el.getAttribute("role") === "group"
      ? Array.prototype.filter.call(el.querySelectorAll("[role=spinbutton]"), isEditable)
      : [];
  }

  /** The parts of such a field: the ref of each, its name and its highest value (12 for a month). */
  function sections(a) {
    return {
      sections: sectionsOf(target(a, false)).map(function (el) {
        return {
          ref: refOf(el),
          name: controlLabel(el),
          max: Number(el.getAttribute("aria-valuemax")) || 0,
        };
      }),
    };
  }

  function isRadio(el) {
    return tagOf(el) === "input"
      ? el.type === "radio"
      : /^(radio|menuitemradio)$/.test(el.getAttribute("role") || "");
  }

  /** What an action left the element in: a checkbox's mark, a field's text (unless it is secret). */
  function state(a) {
    return stateOf(target(a, false));
  }

  function stateOf(el) {
    var res = {};
    var checked = checkedState(el);
    if (checked !== undefined) res.checked = checked;
    var parts = sectionsOf(el);
    if (parts.length) {
      res.value = parts
        .map(function (part) {
          return squash(part.textContent);
        })
        .join(" ");
    } else if (tagOf(el) === "select") {
      res.value = labelsOf(picked(el)).join(", ");
    } else if (!secretKind(el)) {
      if (isTextControl(el)) res.value = String(el.value || "");
      else if (isEditable(el)) {
        res.value = elementText(el);
        res.editable = true;
      } else if (checked === undefined) res.value = clip(elementText(el), 200);
    }
    return res;
  }

  function picked(sel) {
    return Array.prototype.filter.call(sel.options, function (o) {
      return o.selected;
    });
  }
  function labelsOf(options) {
    return options.map(function (o) {
      return clip(o.label || o.text, 60);
    });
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
    if (ty === "hidden" || /(^|\s)cc-|one-time-code/.test(ac) || SECRET_KEY.test(nm))
      return "hidden";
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

  /** Leaves the field that has the focus: what hangs under it closes. */
  function blur() {
    var el = deepActive();
    if (el) el.blur();
    return { ok: true };
  }

  function clearEl(el) {
    if (isTextControl(el)) {
      if (String(el.value || "") === "") return;
      nativeSetValue(el, "");
      fire(el, "input", { inputType: "deleteContentBackward" });
    } else if (isEditable(el)) {
      if (selectAllIn(el) && document.execCommand) document.execCommand("delete");
      if (!elementText(el)) return;
      el.textContent = "";
      fire(el, "input", { inputType: "deleteContentBackward" });
    }
  }

  /** Selects what an editor holds. False when it is empty. */
  function selectAllIn(el) {
    if (!elementText(el)) return false;
    try {
      root.getSelection().selectAllChildren(el);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Gives an element the focus, for real keys. `clear`: an input is emptied; what an editor holds is only selected
   * (`selected`), as an editor keeps its own copy and has to see the key that deletes it. `before`: what it holds then.
   */
  function focus(a) {
    var el = target(a, true);
    // The focus is inside this frame: focusing the frame itself would take it away from there.
    if (el === deepActive() && /^i?frame$/.test(tagOf(el)))
      return { focused: true, tag: tagOf(el), editable: false };
    // It would not take the focus, and the text would go to the field that has it.
    if (isTextControl(el) && (el.disabled || el.readOnly || !isRendered(el)))
      throw new Fail(
        "invalid",
        "the field is " + (el.disabled ? "disabled" : el.readOnly ? "read-only" : "hidden"),
      );
    scrollIntoViewIfNeeded(el);
    focusEl(el);
    var editable = isTextControl(el) || isEditable(el);
    var res = { focused: true, tag: tagOf(el), ref: refOf(el), editable: editable };
    if (!editable) return res;
    if (a.clear && !isTextControl(el) && selectAllIn(el))
      return Object.assign(res, { selected: true });
    if (a.clear) clearEl(el);
    caretToEnd(el);
    return Object.assign(res, { before: stateOf(el).value });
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

  /** {shiftKey, ctrlKey, altKey, metaKey} from ["shift", "ctrl", "alt", "cmd" ...]. */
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
    var before = stateOf(el).value;
    if (!insertText(el, s))
      throw new Fail("invalid", "the element (" + tagOf(el) + ") does not accept text");
    fire(el, "change", {});
    var res = Object.assign({ typed: true, before: before }, stateOf(el));
    if (a.submit) submitFrom(el);
    return res;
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

  /** "Enter", "Meta+a", several keys separated by spaces ("Meta+a Backspace"), `repeat` times. */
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

  // ------------------------------------------------------------------ more helpers
  /** The document and the open shadow roots in it. */
  function deepRoots() {
    var roots = [document];
    for (var i = 0; i < roots.length && i < 20000; i++) {
      var all = roots[i].querySelectorAll("*");
      for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) roots.push(all[j].shadowRoot);
    }
    return roots;
  }

  /** All elements matching `selector` in the document and in open shadow roots (document order, shadow content last). */
  function deepAll(selector) {
    var found = [];
    deepRoots().forEach(function (r) {
      var list;
      try {
        list = r.querySelectorAll(selector);
      } catch (e) {
        throw new Fail("invalid", "bad selector: " + selector);
      }
      for (var i = 0; i < list.length; i++) found.push(list[i]);
    });
    return found;
  }

  /** innerText of one element (layout-aware), falling back to its text content. */
  function elementText(el) {
    var t = layoutAvailable() && typeof el.innerText === "string" ? el.innerText : textIn(el);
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
    /pass(word|wd|code)?|secret|token|auth|session|jwt|credential|api[-_]?key|private|otp|cvv|cvc|card|ssn|bearer|csrf|xsrf|signature|cookie|pwd|(?:^|[\s_-])pin(?:$|[\s_-])/i;
  /** SECRET_KEY for visible prose (labels, placeholders): whole words, so "Author" or "Passport" stay readable. */
  var SECRET_LABEL =
    /\b(password|passcode|cvv|cvc|security code|card number|credit card|one[- ]time|verification code|2fa|otp|pin|(api|access|auth|secret|private)[ _-]?(key|token)|ssn|social security)\b/i;
  // Attributes such as data-token="…" or data-api-key="…", as serialised (always double-quoted).
  var SECRET_ATTR =
    /(\s[\w:.-]{0,64}(?:secret|token|passw(?:or)?d|session|jwt|credential|api[-_]?key|csrf|xsrf|signature)[\w:.-]{0,64}=")[^"]*"/gi;

  // Secrets in inline scripts: "accessToken":"…", accessToken: '…' (the same names as shared/redact.ts SECRET_JSON).
  var SECRET_JSON =
    /((\\{0,4}["']|&quot;|(?<![\w$-]))(?:[\w-]{0,64}(?:token|secret|password|passwd|authorization|(?:api|access|private|client|encryption|signing|auth)[_-]?key|session|jwt|credential|signature|cvv|cvc)[\w-]{0,64}|otp|ssn|pwd|pin)\2\s{0,20}:\s{0,20})(\\{0,4}["']|&quot;)(?:(?!\3)[^\n]){3,8192}\3/gi;
  /** A bare number is secret only under a name that ends in one: "otp": 123456, not "max_tokens": 4096. */
  var SECRET_NUMBER =
    /((\\{0,4}["']|&quot;|(?<![\w$-]))(?:[\w-]{0,64}(?:token|secret|password|passwd|cvv|cvc|otp|pin)|ssn|pwd)\2\s{0,20}:\s{0,20})\d{3,}/gi;

  // Text without spaces (Chinese, Japanese) breaks anywhere: a parameter name and its value are ASCII.
  var BREAK = /[\s"'`<>]|[^\x00-\x7f]/;
  /**
   * `s` from `off`, at most `max` characters, cut only between words. A cut inside `?code=SECRET` would drop the name that
   * marks the value as secret, so a start inside a word skips to the next one, and next_offset is always between two.
   */
  function pageOf(s, off, max) {
    var from = off;
    if (from > 0 && from < s.length && !BREAK.test(s[from - 1]))
      while (from < s.length && !BREAK.test(s[from])) from++;
    var to = Math.min(s.length, from + max);
    if (to < s.length) {
      var back = to;
      while (back > from && !BREAK.test(s[back - 1])) back--;
      if (back > from) to = back;
    }
    var r = { part: s.slice(from, to), truncated: to < s.length };
    if (r.truncated) r.next = to;
    return r;
  }

  /** <meta name="csrf-token" content="…"> and the like (name or property). */
  function secretMeta(el) {
    return (
      tagOf(el) === "meta" &&
      /csrf|xsrf|token|secret|api[-_]?key/i.test(
        (el.getAttribute("name") || "") + " " + (el.getAttribute("property") || ""),
      )
    );
  }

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
        if (secretMeta(n) && n.hasAttribute("content")) n.setAttribute("content", "[hidden]");
      } else if (secretKind(src)) {
        if (n.hasAttribute("value")) n.setAttribute("value", "[hidden]");
        if (t === "textarea") n.textContent = "[hidden]";
      }
    }
    return (inner ? clone.innerHTML : clone.outerHTML)
      .replace(SECRET_ATTR, '$1[hidden]"')
      .replace(SECRET_JSON, "$1$3[hidden]$3")
      .replace(SECRET_NUMBER, "$1[hidden]");
  }

  // ------------------------------------------------------------------ dom
  function dom(a) {
    var mode = String(a.mode || "outer_html");
    var max = Number(a.max_chars) > 0 ? Math.min(Math.floor(Number(a.max_chars)), 200000) : 20000;
    var off = Number(a.offset) > 0 ? Math.floor(Number(a.offset)) : 0;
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
      var hp = pageOf(html, off, max);
      out = { html: hp.part, total_chars: total, truncated: hp.truncated };
      if (hp.truncated) out.next_offset = hp.next;
      if (el.shadowRoot)
        out.shadow_root =
          "open (" +
          el.shadowRoot.childElementCount +
          " children; query inside it with a selector)";
    } else if (mode === "inner_text") {
      var tx = secretKind(el) ? "[hidden]" : elementText(el);
      var tp = pageOf(tx, off, max);
      out = { text: tp.part, total_chars: tx.length, truncated: tp.truncated };
      if (tp.truncated) out.next_offset = tp.next;
    } else if (mode === "attributes") {
      var attrs = {};
      // A card number, one-time code or token field is as secret as a password (secretKind), in any mode.
      var secretField = !!secretKind(el);
      for (var i = 0; i < el.attributes.length; i++) {
        var at = el.attributes[i];
        var secret =
          (at.name === "content" && secretMeta(el)) ||
          (at.name === "value" &&
            (secretField ||
              (tagOf(el) === "input" &&
                /^(password|hidden)$/i.test(el.getAttribute("type") || "")))) ||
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
          props.dataset[dk] = SECRET_KEY.test(dk)
            ? "[hidden]"
            : String(el.dataset[dk]).slice(0, 500);
      }
      out = { attributes: attrs, properties: props };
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
    } else {
      throw new Fail(
        "invalid",
        "mode must be outer_html, inner_html, inner_text, attributes or box",
      );
    }
    return Object.assign(base, out);
  }

  // ------------------------------------------------------------------ hover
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
        if (e.getAttribute("aria-expanded") === "false") return; // a closed dropdown, always on the page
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
      name: cursorName(el),
      title: title,
      tooltip:
        tip ||
        tips
          .filter(function (p) {
            return p.role === "tooltip";
          })
          .map(function (p) {
            return p.text;
          })[0] ||
        "",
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
    return a.ref
      ? {
          hit: describeEl(el),
          ref: refOf(el),
          tag: tagOf(el),
          pane: isPane(el, Number(a.x), Number(a.y)),
        }
      : { hit: describeEl(el) };
  }

  /**
   * An empty box over an object of exactly the same size: an editor's way to have the object selected by a click before it can
   * be dragged (Google Sheets does it with charts). A pane with a move or grab cursor is itself what one drags.
   */
  function isPane(el, x, y) {
    if (!/^(div|span)$/.test(tagOf(el)) || el.childElementCount || squash(el.textContent))
      return false;
    if (/move|grab|resize/.test((styleOf(el) || {}).cursor || "")) return false;
    var under = document.elementsFromPoint(x, y);
    under = under[under.indexOf(el) + 1];
    if (!under || under === el) return false;
    var a = el.getBoundingClientRect();
    var b = under.getBoundingClientRect();
    return (
      Math.abs(a.x - b.x) < 1 &&
      Math.abs(a.y - b.y) < 1 &&
      Math.abs(a.width - b.width) < 1 &&
      Math.abs(a.height - b.height) < 1
    );
  }

  function hover_info(a) {
    var el = target(a, false);
    var r = hoverInfo(el);
    r.hovered = true;
    return r;
  }

  // ------------------------------------------------------------------ scroll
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

  function scrollResult(box) {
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
    // From right to left the start is on the right, and further left is negative.
    var rtl = (styleOf(box || document.documentElement) || {}).direction === "rtl";
    var toStart = x === 0;
    var toEnd = Math.abs(x) + cw >= w - 2;
    var r = {
      scroll_y: y,
      scroll_height: h,
      scroll_x: x,
      scroll_width: w,
      client_height: ch,
      client_width: cw,
      at_top: y <= 0,
      at_bottom: y + ch >= h - 2,
      at_left: rtl ? toEnd : toStart,
      at_right: rtl ? toStart : toEnd,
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
    // At a viewport point (the pane under the pointer scrolls, like a wheel there) and by an amount of wheel ticks (100 px each).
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
      return scrollResult(scrollableAncestor(el));
    }
    var box = el ? (scrollBox(el) ? el : scrollableAncestor(el)) : null;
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
    if (toX === cur.x && toY === cur.y) {
      // Only asked where it is: setting even the same position would stop a smooth scroll on its way.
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
    var res = scrollResult(box);
    res.moved = Math.round(cur.x) !== res.scroll_x || Math.round(cur.y) !== res.scroll_y;
    return res;
  }

  // ------------------------------------------------------------------ find / select text
  /** The row a table cell is in: what was looked for is usually the name, and what is wanted the cell next to it. */
  function rowText(el) {
    var cell = el.closest("td,th,[role=cell],[role=gridcell],[role=rowheader]");
    var row = cell && cell.closest("tr,[role=row]");
    if (!row) return "";
    var text = Array.prototype.map
      .call(row.children, function (c) {
        return squash(textIn(c));
      })
      .filter(Boolean)
      .join(" | ");
    return text.length <= 200 ? text : ""; // a table used for layout
  }

  function find(a) {
    if (a.inner && root.top === root) return { count: 0, shown: 0, matches: [] };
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
        if (!pe || SKIP[tagOf(pe)] || tagOf(pe) === "textarea") continue; // what it holds is its value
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
              context: clip(
                rowText(pe) || val.slice(Math.max(0, at - 60), at + needle.length + 60),
                200,
              ),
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
        if (SKIP[tagOf(el)] || flat(textIn(el)).indexOf(want) < 0) continue;
        var inner = false;
        for (var c = el.firstElementChild; c && !inner; c = c.nextElementSibling)
          inner = flat(textIn(c)).indexOf(want) >= 0;
        if (inner || isHidden(el, styleOf(el))) continue;
        var rb = el.getBoundingClientRect();
        if (layout && !(rb.width > 0 && rb.height > 0)) continue;
        var known = false;
        for (var mi = 0; mi < matches.length && !known; mi++) known = matches[mi].ref === refOf(el);
        if (known) continue;
        total++;
        added++;
        matches.push({
          text: clip(squash(textIn(el)), 120),
          tag: tagOf(el),
          ref: refOf(el),
          in_viewport:
            rb.bottom > 0 &&
            rb.right > 0 &&
            rb.top < (root.innerHeight || 0) &&
            rb.left < (root.innerWidth || 0),
          rect: {
            x: Math.round(rb.left),
            y: Math.round(rb.top),
            width: Math.round(rb.width),
            height: Math.round(rb.height),
          },
        });
      }
      // What can be clicked now first: visible, then on screen.
      matches.sort(function (x, y) {
        return shows(y) - shows(x) || y.in_viewport - x.in_viewport;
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

  // ------------------------------------------------------------------ find an element by description (no LLM: a ranking)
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

  // Languages that are written without spaces (Chinese, Japanese, Thai …) may begin a word at any character.
  var LETTER = /[\p{L}\p{M}\p{N}]/u;
  var UNSPACED =
    /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
  function sameWord(a, b) {
    return LETTER.test(a) && LETTER.test(b) && !UNSPACED.test(a) && !UNSPACED.test(b);
  }

  /** 2: `hay` has `w` as whole words, 1: only within a word, 0: not at all. */
  function hasWord(hay, w) {
    var has = 0;
    for (var i = hay ? hay.indexOf(w) : -1; i >= 0; i = hay.indexOf(w, i + 1)) {
      has = 1;
      var end = i + w.length;
      if (!sameWord(hay.charAt(i - 1), w.charAt(0)) && !sameWord(w.slice(-1), hay.charAt(end)))
        return 2;
    }
    return has;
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
      if (isHidden(el, st) || closestOut(el, "[hidden],[aria-hidden=true]")) continue;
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
              : textIn(el),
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
        in_viewport: r.inView,
        rect: {
          x: Math.round(r.rc.left),
          y: Math.round(r.rc.top),
          width: Math.round(r.rc.width),
          height: Math.round(r.rc.height),
        },
      };
    });
    var res = { count: keep.length, shown: out.length, matches: out };
    if (!out.length)
      res.note =
        "nothing on the page matches that description: take a snapshot, or search for up to three words that are on the page";
    return res;
  }

  // ------------------------------------------------------------------ an element by the words on it
  var USABLE =
    "a[href],area[href],button,input,select,textarea,summary,[role],[tabindex],[contenteditable],[onclick]";
  var CONTROLS =
    /^(textbox|searchbox|combobox|listbox|checkbox|radio|switch|slider|spinbutton|file)$/;

  /** For comparing names: case, spacing and the star or colon after a label do not count. */
  function plain(s) {
    return squash(s)
      .toLowerCase()
      .replace(/[\s:*…]+$/, "");
  }

  /** Role and name as the outline gives them; null for an element that is not there to be used. */
  function roleAndName(el) {
    if (sectionsOf(el).length) return { role: "group", name: controlLabel(el) };
    var c = classify(el, styleOf(el));
    return c && c.kind === "action"
      ? { role: c.role, name: describeAction(el, c.role).name }
      : null;
  }

  /** Whether an element can be what an action needs: a field to type into, a list, a form control, an option of an open list. */
  function suits(el, role, want) {
    if (want === "edit") return isTextControl(el) || isEditable(el);
    if (want === "control")
      return (
        role === "group" || CONTROLS.test(role) || el.getAttribute("aria-haspopup") === "listbox"
      );
    if (want === "toggle") return isToggle(el);
    return true;
  }

  /** Text without spaces: "Chart" in "C<u>h</u>art", and a name whose parts are laid out as separate boxes. */
  function flat(s) {
    return String(s || "")
      .replace(/\s+/g, "")
      .toLowerCase();
  }

  /** A quick no for most of the page, before the costly work of naming an element. */
  function mayBeCalled(el, want) {
    if (/^(input|select|textarea)$/.test(tagOf(el)) || isEditable(el)) return true;
    if (el.shadowRoot || el.hasAttribute("aria-labelledby")) return true;
    if (el.querySelector("[alt],[aria-label],svg title,slot")) return true;
    return (
      flat(
        [el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")].join(" "),
      ).indexOf(flat(want)) >= 0
    );
  }

  /**
   * How well a name fits: 4 the same, 3 the same but for a count ("Inbox (12)"), or as the placeholder or title, 2 has it as
   * whole words, 0 not: "Subscribe" is not "Unsubscribe".
   */
  function nameFit(el, name, want) {
    var n = plain(name);
    if (n === want) return 4;
    var other = ["placeholder", "title", "aria-label", "alt"].some(function (at) {
      return plain(el.getAttribute(at)) === want;
    });
    if (other) return 3;
    if (hasWord(n, want) !== 2) return 0;
    return /\p{L}/u.test(n.replace(want, "")) ? 2 : 3;
  }

  /** The innermost elements that show exactly these words, for what has a click handler but no role. */
  function byText(want) {
    var hits = new Set();
    deepRoots().forEach(function (r) {
      var words = document.createTreeWalker(r === document ? document.body || r : r, 4, null);
      for (var node = words.nextNode(); node; node = words.nextNode()) {
        var el = node.parentElement;
        if (el && !SKIP[tagOf(el)] && plain(node.nodeValue) === want) hits.add(el);
      }
    });
    return Array.from(hits);
  }

  /** The parts of the page with this name, to drop something on or to scroll. */
  function namedParts(want, roles) {
    return deepAll("[aria-label],[aria-labelledby]").filter(function (el) {
      var c = classify(el, styleOf(el));
      if (!c || c.kind !== "landmark" || (roles && roles.indexOf(c.role) < 0)) return false;
      return plain(partName(el)) === want;
    });
  }

  /** The heading over each of `list`, "" when there is none. */
  function headingsOver(list) {
    var heads = deepAll("h1,h2,h3,h4,h5,h6,legend,[role=heading]").filter(isShown);
    return list.map(function (el) {
      var over = heads.filter(function (h) {
        return h.compareDocumentPosition(el) & 4; // el comes after it
      });
      return over.length ? squash(over[over.length - 1].textContent) : "";
    });
  }

  /** Classes that say how a box looks (Tailwind, Bootstrap), not what it is: "order-2" is one, "order-item" is not. */
  var LOOKS = new RegExp(
    "^(?:[\\w-]+:)*-?(?:" +
      [
        "(?:[mp][trblxyse]?|[whdz]|gap|space|text|font|leading|tracking|bg|border|divide|ring|outline|rounded|shadow|opacity|items|justify|min|max|overflow|duration|ease|delay|animate|cursor|pointer-events|whitespace|line-clamp|backdrop|translate)-.+",
        "(?:top|right|bottom|left|start|end|inset|inset-[xy]|size|basis|order|col|row|scale|rotate|grid-cols|grid-rows)-(?:\\d.*|\\[.+|auto|full|px|first|last|none|(?:span|start|end|sm|md|lg|xl|xxl)(?:-.+)?)",
        "(?:self|content|place-\\w+|object|float|align|select|position|break|shrink|grow)-(?:\\d+|auto|start|end|center|between|around|evenly|stretch|baseline|cover|contain|fill|none|left|right|top|middle|bottom|text|all|words|keep|relative|absolute|fixed|sticky|static)",
        "(?:flex|inline).*|grid|block|container|relative|absolute|fixed|sticky|static|border|rounded|shadow|ring|outline|truncate|grow|shrink|transition|transform|uppercase|lowercase|capitalize|italic|underline|visible|antialiased",
      ].join("|") +
      ")$",
  );
  /** What a box is made of: the entries of a list are made alike, the head and the body of a card are not. */
  function shapeOf(el) {
    return Array.prototype.map.call(el.children, tagOf).join();
  }
  /** What an entry of a list has in common with the others. */
  function kindOf(el) {
    return el.className + "\n" + shapeOf(el);
  }
  function shareClass(a, b) {
    return Array.prototype.some.call(a.classList, function (c) {
      return b.classList.contains(c) && !LOOKS.test(c);
    });
  }

  /** Rows, entries and cards: `b` is one more like `a`. `kinds`: how many there are of each kind in a box. */
  function alike(a, b, kinds) {
    var role = b.getAttribute("role");
    if (a === b || tagOf(a) !== tagOf(b) || a.getAttribute("role") !== role) return false;
    if (tagOf(b) === "tr") return !!b.querySelector("td"); // not the header
    if (role === "row") return !b.querySelector("[role=columnheader]");
    if (/^(li|article|tbody)$/.test(tagOf(b)) || role === "listitem") return true;
    var section = tagOf(b) === "section";
    var same = a.className === b.className && a.classList.length > 0;
    if (!section && !same && !shareClass(a, b)) return false;
    var headed = "h1,h2,h3,h4,h5,h6,[role=heading]";
    if (a.querySelector(headed) && b.querySelector(headed)) return true;
    var shape = shapeOf(a);
    var ra = a.getBoundingClientRect();
    var rb = b.getBoundingClientRect();
    // Beside each other they are cards when they are made of the same parts, or else the columns of a row.
    if (ra.top < rb.bottom && rb.top < ra.bottom)
      return a.children.length > 1 && shape === shapeOf(b);
    return shape === shapeOf(b) || shareClass(a, b) || kinds(a.parentNode).get(kindOf(a)) > 1;
  }

  /** The text of a box that can be seen, with a space between its pieces. */
  function apart(el) {
    var pieces = [];
    var walk = document.createTreeWalker(el, 4, null);
    for (var node = walk.nextNode(); node; node = walk.nextNode()) {
      var box = node.parentElement;
      if (!/\S/.test(node.nodeValue) || !box || tagOf(box) === "textarea" || SKIP[tagOf(box)])
        continue;
      if (isRendered(box)) pieces.push(node.nodeValue);
    }
    return pieces.join(" ");
  }

  /**
   * Those of `list` with the words `near` closest by: the smallest part of the page that holds both is the smallest. When that
   * leaves several, those under a heading with these words. Only whole words that can be seen count.
   */
  function closestTo(list, near, asked, prefix) {
    var want = flat(near);
    var words = plain(near);
    var memo = function (of) {
      var known = new Map();
      return function (el) {
        if (!known.has(el)) known.set(el, of(el));
        return known.get(el);
      };
    };
    var shown = memo(elementText);
    var text = memo(function (el) {
      return flat(shown(el));
    });
    var kinds = memo(function (parent) {
      var count = new Map();
      Array.prototype.forEach.call(parent.children, function (c) {
        count.set(kindOf(c), (count.get(kindOf(c)) || 0) + 1);
      });
      return count;
    });
    // "Item 1" is not in "Item 10". Words may be laid out as boxes with no space between them.
    var has = memo(function (el) {
      if (text(el).indexOf(want) < 0) return false;
      return hasWord(plain(shown(el)), words) === 2 || hasWord(plain(apart(el)), words) === 2;
    });
    var holders = memo(function (parent) {
      return Array.prototype.filter.call(parent.children, has);
    });
    /** Whether, in `box`, the words are those of another row, entry or card than the one `el` is in. */
    var ofAnother = function (box, el) {
      var mine = el;
      while (around(mine) !== box) mine = around(mine);
      if (mine === el) return false;
      var parts = holders(mine.parentNode);
      var others = parts.every(function (part) {
        return alike(mine, part, kinds);
      });
      if (!parts.length || !others) return false;
      // Only a cell, or a line of buttons, when it has no words of its own.
      var own = text(mine);
      var buttons = mine.querySelectorAll("button,[role=button]");
      for (var i = 0; i < buttons.length; i++) own = own.replace(text(buttons[i]), "");
      return !!own;
    };
    var boxOf = memo(function (el) {
      var box = around(el);
      while (box && !has(box)) box = around(box);
      return box;
    });
    var left = list.filter(function (el) {
      return boxOf(el) && !ofAnother(boxOf(el), el);
    });
    if (!left.length)
      throw new Fail(
        "no_element",
        list.some(boxOf)
          ? asked +
              " is on the page, but not with " +
              q(near) +
              ": " +
              listed(list, prefix).join("; ") +
              ". Pass a ref if one of these is right"
          : asked + ": the words " + q(near) + " are not on the page",
      );
    var size = function (el) {
      return text(boxOf(el)).length;
    };
    var best = Math.min.apply(null, left.map(size));
    var closest = left.filter(function (el) {
      return size(el) === best;
    });
    if (closest.length < 2) return closest;
    var over = headingsOver(closest);
    var under = closest.filter(function (_el, i) {
      return hasWord(plain(over[i]), words) === 2;
    });
    return under.length ? under : closest;
  }

  /** Equal names are listed up to this many. */
  var MAX_LISTED = 6;

  /** What is in front, when a dialog is open or something covers the others: enough of it to tell whether it is one. */
  function inFront(list) {
    var modal = list.filter(function (el) {
      for (var n = el; n; n = around(n)) {
        if (n.getAttribute("aria-modal") === "true") return true;
        try {
          if (n.matches("dialog:modal")) return true;
        } catch (e) {
          /* :modal is not known here */
        }
      }
      return false;
    });
    if (modal.length) return modal;
    var covered = function (el) {
      return centerOf(el).in_viewport && !clickPoint(el, shownParts(el)).at;
    };
    var free = [];
    for (var i = 0; i < list.length && i < 200 && free.length <= MAX_LISTED; i++)
      if (!covered(list[i])) free.push(list[i]);
    return free.length ? free : list;
  }

  /** The first of `list` as the model can name them: the ref, and what tells it from the others. */
  function listed(list, prefix) {
    var first = list.slice(0, MAX_LISTED);
    return whereabouts(first)
      .map(function (where, i) {
        return (prefix || "") + refOf(first[i]) + where;
      })
      .concat(list.length > MAX_LISTED ? "…" : []);
  }

  /** Of a menu item and the link inside it, both with these words, the link. Of a control and the list it opens, the control. */
  function innermost(list) {
    var all = new Set(list);
    var outer = new Set();
    var lists = new Set();
    list.forEach(function (el) {
      if (el.hasAttribute("aria-controls")) lists.add(el.getAttribute("aria-controls"));
      for (var n = around(el); n && !outer.has(n); n = around(n)) if (all.has(n)) outer.add(n);
    });
    return list.filter(function (el) {
      return !outer.has(el) && !(el.id && lists.has(el.id));
    });
  }

  /** What tells each of several equal names from the others: its table row, the heading over it, or the text around it. */
  function whereabouts(list) {
    var beside = list.map(function (el) {
      var own = squash(textIn(el)).length;
      for (var box = around(el), i = 0; box && i < 5; box = around(box), i++) {
        var t = squash(textIn(box));
        if (t.length > own + 2) return t;
      }
      return "";
    });
    var ways = [
      ["in", list.map(rowText)],
      ["under", headingsOver(list)],
      ["by", beside],
    ].map(function (way) {
      return way[1].map(function (text) {
        return text ? " " + way[0] + " " + q(clip(text, 60)) : "";
      });
    });
    // The way that tells most of them apart, or says anything at all.
    var told = ways.map(function (way) {
      return new Set(way).size + (way.join("") ? 0.5 : 0);
    });
    return ways[told.indexOf(Math.max.apply(null, told))];
  }

  function byName(a) {
    var want = plain(a.name);
    if (!want) throw new Fail("invalid", "name is empty");
    var role = a.role ? String(a.role).toLowerCase() : "";
    var roles = role ? [role].concat(FIND_ROLES[role] || []) : null;
    var asked = (role ? role + " " : "") + q(clip(a.name, 80));
    var there = function (el) {
      if (layoutAvailable() && !shownParts(el).length) return false;
      // While its list is open some libraries mark all of the page behind the list as hidden, the control too.
      return (
        el.getAttribute("aria-expanded") === "true" ||
        !closestOut(el, "[hidden],[aria-hidden=true],[inert]")
      );
    };
    var fits = [];
    var best = 0;
    var hidden = 0;
    (a.want === "option" ? optionsOf(a.opener) : deepAll(USABLE)).forEach(function (el) {
      if (!mayBeCalled(el, want)) return;
      var is =
        roleAndName(el) || (a.want === "option" && { role: "option", name: contentName(el) });
      if (!is || !suits(el, is.role, a.want)) return;
      if (roles && roles.indexOf(is.role) < 0 && roles.indexOf(el.getAttribute("role")) < 0) return;
      var fit = nameFit(el, is.name, want);
      if (!fit) return;
      if (!there(el)) return void (hidden = Math.max(hidden, fit));
      fits.push({ el: el, fit: fit });
      best = Math.max(best, fit);
    });
    // "Delete" in a closed menu is meant, not "Delete history" beside it.
    var instead = best < 3 && hidden >= 3 ? fits.slice(0, 3) : [];
    if (instead.length) fits = [];
    var list = fits
      .filter(function (f) {
        return f.fit === best;
      })
      .map(function (f) {
        return f.el;
      });
    if (!list.length && !roles && !a.want) {
      var texts = byText(want);
      list = texts.filter(there);
      hidden += texts.length;
    }
    if (!list.length && !a.want) list = namedParts(want, roles).filter(there);
    list = innermost(list);
    if (!list.length)
      throw new Fail(
        "no_element",
        hidden && a.want !== "option"
          ? asked +
              " is on the page but hidden (in a closed menu or dialog?)" +
              (instead.length ? ". Shown: " : "") +
              instead
                .map(function (f) {
                  return (a.prefix || "") + refOf(f.el) + " " + q(clip(roleAndName(f.el).name, 60));
                })
                .join(", ")
          : missing(a, asked),
      );
    [].concat(a.near || []).forEach(function (near) {
      list = closestTo(list, near, asked, a.prefix);
    });
    if (list.length > 1) list = inFront(list);
    if (list.length > 1)
      throw new Fail(
        "ambiguous",
        (list.length > MAX_LISTED ? "more than " + MAX_LISTED : list.length) +
          " elements match " +
          asked +
          ": " +
          listed(list, a.prefix).join("; ") +
          ". Pass one of these refs, or near: words beside the right one, or in the heading over it",
      );
    return list[0];
  }

  // ------------------------------------------------------------------ the options of an open list
  var OPTIONS = "[role=option],[role=treeitem]";
  var ROWS = "li,[role=menuitem],[role=menuitemradio],[data-value],[title],[tabindex]";
  function shownRows(selector) {
    return deepAll(selector).filter(function (el) {
      return isShown(el) && !closestOut(el, "[aria-hidden=true]");
    });
  }

  /** The control whose list was opened last, and what was on the page before: an option is not something that was there. */
  var opened = { control: null, before: null };
  /** Called before a click or key opens the list of the control `ref`. */
  function will_open(a) {
    opened = { control: byRef(a.ref), before: new WeakSet(shownRows(OPTIONS + "," + ROWS)) };
    return {};
  }

  /** The list that a control says it opened, by id; not the box in it that shows the value, which some point to as well. */
  function listOf(control) {
    if (!control) return null;
    var ids = ["aria-owns", "aria-controls"].map(function (at) {
      return control.getAttribute(at) || "";
    });
    var rootNode = control.getRootNode();
    return (
      ids
        .join(" ")
        .split(/\s+/)
        .map(function (id) {
          return (
            id &&
            ((rootNode.getElementById && rootNode.getElementById(id)) ||
              document.getElementById(id))
          );
        })
        .filter(function (el) {
          return el && !contains(control, el);
        })[0] || null
    );
  }

  /**
   * The options that can be seen of the control `ref`: those in it, or in the list that it points to. Without such a list, or
   * with one that is only there for screen readers, what came up since `will_open`.
   */
  function optionsOf(ref) {
    var control = ref ? byRef(ref) : null;
    var box = listOf(control);
    var inside = function (part, list) {
      return list.filter(function (el) {
        return el !== part && contains(part, el);
      });
    };
    var options = shownRows(OPTIONS);
    var own = control ? inside(control, options) : [];
    if (own.length) return own;
    if (box && isShown(box)) {
      own = inside(box, options);
      return own.length ? own : inside(box, shownRows(ROWS));
    }
    if (!control) return options;
    // Some pages draw the control anew when its value changes.
    if (opened.control && !opened.control.isConnected) opened.control = control;
    if (opened.control !== control) {
      // Not opened by a click of Vixi's: only what surely belongs to it, not a tree elsewhere on the page.
      var part = box && box.parentElement;
      if (part) return part === document.body ? [] : inside(part, shownRows(ROWS));
      return options.filter(function (el) {
        return el.getAttribute("role") === "option";
      });
    }
    var cameUp = function (el) {
      return !opened.before.has(el) && el !== control;
    };
    options = options.filter(cameUp);
    // Without the role of one it may be anything that came up meanwhile, when the control says that no list is open.
    if (options.length || control.getAttribute("aria-expanded") === "false") return options;
    var rows = shownRows(ROWS).filter(cameUp);
    var beside = box && box.parentElement ? inside(box.parentElement, rows) : [];
    return beside.length ? beside : rows;
  }

  /** Whether the control `ref` has a list open that closes again. */
  function list_open(a) {
    var control = byRef(a.ref);
    var expanded = control && control.getAttribute("aria-expanded");
    return {
      open:
        !!control &&
        control.getAttribute("role") !== "listbox" &&
        (expanded
          ? expanded === "true"
          : opened.control === control && optionsOf(a.ref).length > 0),
    };
  }

  /** Whether `el` is a part of the label next to `control`, which may name values too: "Sauces (Mayo, Pesto)". */
  function inLabel(el, control) {
    var ids = (control.getAttribute("aria-labelledby") || "").split(/\s+/);
    if (contains(control, el)) return false; // it may be labelled by its own value
    for (var n = el; n && !contains(n, control); n = around(n))
      if (/^(label|legend)$/.test(tagOf(n)) || (n.id && ids.indexOf(n.id) >= 0)) return true;
    return false;
  }

  /** Whether the control `ref` shows `name` as one of the values it has, outside its list. */
  function holds(a) {
    var control = byRef(a.ref);
    var box = null;
    for (var n = control; n; n = around(n)) {
      if (n.getBoundingClientRect().height > 160) break;
      if (n.querySelectorAll("input:not([type=hidden]),select,textarea").length > 1) break;
      box = n;
    }
    if (!box) return { holds: false };
    var list = listOf(control);
    var values = function (s) {
      return ", " + plain(s).replace(/\s*[,;×✕✖]\s*/g, ", ") + ", "; // "Mayo,Pesto", "Pesto ×"
    };
    var want = values(a.name);
    var found = deepRoots().some(function (r) {
      var inside = r === box.getRootNode() ? box : r.host && contains(box, r.host) ? r : null;
      if (!inside) return false;
      var words = document.createTreeWalker(inside, 4, null);
      for (var node = words.nextNode(); node; node = words.nextNode()) {
        var el = node.parentElement;
        if (values(node.nodeValue).indexOf(want) < 0) continue;
        if (!el || !isShown(el) || (list && contains(list, el))) continue;
        if (inLabel(el, control)) continue;
        if (!closestOut(el, "[role=listbox],[role=option]")) return true;
      }
      return false;
    });
    return { holds: found };
  }

  /**
   * Scrolls the open list on by most of what it shows, or back to its start: a long list has only the rows on the page that
   * can be seen. `ref`: the control it belongs to.
   */
  function turn_list(a) {
    // Not only what the user can scroll: some lists hide their scrollbar and draw their own.
    var scrolls = function (el) {
      return (
        el.clientHeight > 40 &&
        el.scrollHeight > el.clientHeight + 2 &&
        (styleOf(el) || {}).overflowY !== "visible"
      );
    };
    var pane = optionsOf(a.ref)[0] || null;
    while (pane && !scrolls(pane)) pane = around(pane);
    // What holds the control too is the page around the list.
    var control = byRef(a.ref);
    if (!pane || (pane !== control && contains(pane, control || document.body)))
      return { moved: false };
    var from = pane.scrollTop;
    pane.scrollTop = a.start ? 0 : from + Math.max(20, pane.clientHeight * 0.8);
    return { moved: pane.scrollTop !== from };
  }

  function missing(a, asked) {
    if (a.want === "option") {
      var names = optionsOf(a.opener).map(function (el) {
        return clip(contentName(el), 40);
      });
      return names.length
        ? "no option " +
            asked +
            ". The list has: " +
            names.slice(0, 15).join(", ") +
            (names.length > 15 ? ", …" : "")
        : "no option " + asked + ": no list is open";
    }
    var closest = [];
    try {
      // Not while the caller is still waiting for it: this looks at the whole page.
      if (!a.quiet) closest = findByQuery({ query: a.name, limit: 3 }).matches;
    } catch (e) {
      /* no words to look for */
    }
    return (
      "nothing on the page is called " +
      asked +
      (closest.length
        ? ". Closest: " +
          closest
            .map(function (m) {
              return (a.prefix || "") + m.ref + " " + m.role + " " + q(clip(m.name, 60));
            })
            .join(", ")
        : "")
    );
  }

  // ------------------------------------------------------------------ form_input (set a control's value by ref)
  function truthy(v) {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    var s = String(v).trim().toLowerCase();
    if (/^(true|on|yes|checked|1|y)$/.test(s)) return true;
    if (/^(false|off|no|unchecked|0|n|)$/.test(s)) return false;
    throw new Fail("invalid", "for a checkbox or switch, value must be true or false");
  }

  /** The option of a <select> by its value or its words. */
  function optionFor(sel, want) {
    var words = plain(want);
    var all = Array.prototype.slice.call(sel.options);
    var label = function (o) {
      return plain(o.label || o.text);
    };
    var off = function (o) {
      return o.disabled || (tagOf(o.parentElement) === "optgroup" && o.parentElement.disabled);
    };
    var fits = [
      function (o) {
        return o.value === String(want);
      },
      function (o) {
        return label(o) === words;
      },
      function (o) {
        return words && hasWord(label(o), words) === 2;
      },
    ].reduce(function (hits, fit) {
      return hits.length ? hits : all.filter(fit);
    }, []);
    var on = fits.filter(function (o) {
      return !off(o);
    });
    var few = function (list) {
      return labelsOf(list.slice(0, 12)).join(" | ") + (list.length > 12 ? " | …" : "");
    };
    var asked = JSON.stringify(String(want));
    if (!fits.length)
      throw new Fail("no_element", "no option matches " + asked + " (options: " + few(all) + ")");
    if (!on.length) throw new Fail("disabled", "the option " + asked + " is disabled");
    if (on.length > 1 && label(on[0]) !== words && on[0].value !== String(want))
      throw new Fail("ambiguous", asked + " fits several options: " + few(on));
    return on[0];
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
      if (!el.multiple && wants.length !== 1)
        throw new Fail("invalid", "this <select> takes one value; it is not a multi-select");
      var chosen = wants
        .map(function (w) {
          return optionFor(el, w);
        })
        .sort(function (x, y) {
          return x.index - y.index;
        });
      focusEl(el);
      if (el.multiple)
        for (var m = 0; m < el.options.length; m++)
          el.options[m].selected = chosen.indexOf(el.options[m]) >= 0;
      else {
        chosen[0].selected = true;
        nativeSetValue(el, chosen[0].value);
      }
      fire(el, "input", {});
      fire(el, "change", {});
      var values = chosen.map(function (o) {
        return o.value;
      });
      return {
        // A page that keeps the value itself may put the old one back.
        set: chosen.every(function (o) {
          return o.selected;
        }),
        kind: el.multiple ? "multiselect" : "select",
        value: el.multiple ? values : values[0],
        label: labelsOf(chosen),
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
        var radios = el.getRootNode().querySelectorAll("input[type=radio]");
        for (var r = 0; r < radios.length; r++) {
          if (
            radios[r].name === el.name &&
            radios[r].form === el.form &&
            (radios[r].value === val || plain(controlLabel(radios[r])) === plain(val))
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
      if (
        String(el.value) !== str &&
        !(ty === "number" && el.value && str.trim() && Number(el.value) === Number(str))
      ) {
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
      } else if (str && el.validity && !el.validity.valid)
        res.note = clip("the field does not allow this value. " + el.validationMessage, 160);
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

  // ------------------------------------------------------------------ drag, upload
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
  var MAX_FILE = 50 * 1024 * 1024;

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
    if (u.size > MAX_FILE) {
      delete uploads[id];
      throw new Fail("invalid", "file is too large (max 50 MB)");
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
      } else throw new Fail("invalid", "each file needs an uploaded id");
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

  /** Forgets the files of an upload that failed. */
  function drop_files(a) {
    a.files.forEach(function (f) {
      delete uploads[f.id];
    });
    return {};
  }

  function upload(a) {
    var el;
    if (a.ref == null && !a.selector && typeof a.x === "number" && typeof a.y === "number") {
      el = deepElementFromPoint(a.x, a.y); // a drop target by coordinates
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

  // ------------------------------------------------------------------ frames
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
            focused: f === deepActive(),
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

  // ------------------------------------------------------------------ the user's own input (shared control)
  var act = { n: 0, kinds: {}, ts: 0, target: "", busyUntil: 0 };
  var ACT_EVENTS = ["pointerdown", "keydown", "input", "wheel", "dragstart", "drop"];
  function onUser(e) {
    // When the input was made, not when a busy page got round to it: by then Vixi's own may look like the user's.
    var late = Math.max(0, performance.now() - e.timeStamp) || 0;
    if (!e.isTrusted || Date.now() - late < act.busyUntil) return;
    // Chrome marks these trusted when a script clicks a checkbox or its label; a person's own come with a click or a key.
    if (e.type === "input" && (!e.inputType || Date.now() < script.until)) return;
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

  // ------------------------------------------------------------------ what an agent's own script does, shown by the cursor
  var script = { until: 0, shownAt: 0 };
  var SCRIPT_EVENTS = ["click", "input"];
  var CURSOR_EVERY_MS = 120;
  function onScripted(e) {
    var now = Date.now();
    var overlay = root.__vixiOverlay;
    if (now >= script.until || e.isTrusted || !overlay || now - script.shownAt < CURSOR_EVERY_MS)
      return;
    var el = e.composedPath ? e.composedPath()[0] : e.target;
    if (!el || el.nodeType !== 1 || !isShown(el)) return;
    var c = centerOf(el);
    if (!c.in_viewport) return;
    script.shownAt = now;
    var typing = e.type === "input" && (isTextControl(el) || isEditable(el));
    var name = secretKind(el) ? "" : clip(cursorName(el), 40);
    if (/\S{28}/.test(name)) name = ""; // a key or a token, not a name
    var key = typing ? "type" : "click";
    overlay.apply({
      type: "vixi:overlay",
      op: "cursor",
      action: key,
      x: c.x,
      y: c.y,
      brief: true,
      labelKey: name ? key : key + "Any",
      labelArg: name || undefined,
    });
  }
  SCRIPT_EVENTS.forEach(function (t) {
    root.addEventListener(t, onScripted, { capture: true, passive: true });
  });

  function scripted(a) {
    script.until = Date.now() + Math.max(0, Math.min(Number(a.ms) || 0, 600000));
    return { ok: true };
  }

  // ------------------------------------------------------------------ dialogs and messages that came up
  var NOTICES =
    "dialog[open],[role=dialog],[role=alertdialog],[role=alert],[role=status],[aria-live=assertive]";
  var toldOf = new WeakMap(); // the dialog or message → its words when they were last reported
  /** Those on the page whose words are new since the last call. */
  function notices() {
    var news = [];
    var seen = [];
    var list = document.querySelectorAll(NOTICES);
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (isHidden(el, styleOf(el)) || (layoutAvailable() && !isShown(el))) continue;
      var inside = seen.some(function (o) {
        return contains(o, el);
      });
      if (inside) continue;
      seen.push(el);
      var words = clip(elementText(el), 200);
      if (!words || toldOf.get(el) === words) continue;
      toldOf.set(el, words);
      news.push(
        (el.getAttribute("role") || tagOf(el)) +
          " [ref=" +
          refOf(el) +
          "] " +
          JSON.stringify(words),
      );
    }
    return news.slice(0, 3);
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
      appeared: notices(),
    };
    if (a.reset !== false) {
      act.n = 0;
      act.kinds = {};
    }
    return r;
  }

  root.addEventListener("pointerdown", onPress, { capture: true, passive: true });

  root.__vixiAgentCleanup = function () {
    root.removeEventListener("pointerdown", onPress, { capture: true });
    root.removeEventListener("message", onMessage, true);
    ACT_EVENTS.forEach(function (t) {
      root.removeEventListener(t, onUser, { capture: true });
    });
    SCRIPT_EVENTS.forEach(function (t) {
      root.removeEventListener(t, onScripted, { capture: true });
    });
  };

  // ------------------------------------------------------------------ a picture of the whole page
  var scrolledFrom = null;
  /** Scrolls the page to its top, where sticky and fixed parts belong in such a picture; `back` returns to where it was. */
  function top(a) {
    if (a.back) {
      if (scrolledFrom) root.scrollTo(Object.assign({ behavior: "instant" }, scrolledFrom));
      scrolledFrom = null;
      return { ok: true };
    }
    var pane = scrollTarget();
    scrolledFrom = root.scrollX || root.scrollY ? { left: root.scrollX, top: root.scrollY } : null;
    if (scrolledFrom) root.scrollTo({ left: 0, top: 0, behavior: "instant" });
    return { moved: !!scrolledFrom, pane: pane ? refOf(pane) : null };
  }

  /** The point where the keyboard's input goes, for the cursor; null when nothing has the focus. */
  function focused() {
    var el = deepActive();
    if (!el || el === document.body || el === document.documentElement || !isShown(el))
      return { at: null };
    var c = centerOf(el);
    var secret = secretKind(el);
    return {
      at: c.in_viewport ? { x: c.x, y: c.y } : null,
      name: secret === "hidden" ? "" : cursorName(el),
      secret: secret,
    };
  }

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

  var agent = {
    version: VERSION,
    snapshot: api(snapshot),
    text: api(text),
    resolve: api(resolve),
    reveal: api(reveal),
    aim: api(aim),
    landed: api(landed),
    state: api(state),
    sections: api(sections),
    focus: api(focus),
    blur: api(blur),
    click: api(click),
    type: api(type),
    press: api(press),
    scroll: api(scroll),
    check: api(check),
    dom: api(dom),
    hover: api(hover),
    hover_info: api(hover_info),
    at: api(at),
    find: api(find),
    form_input: api(form_input),
    drag: api(drag),
    put_file: api(put_file),
    drop_files: api(drop_files),
    upload: api(upload),
    frames: frames,
    busy: api(busy),
    activity: api(activity),
    scripted: api(scripted),
    top: api(top),
    focused: api(focused),
    will_open: api(will_open),
    list_open: api(list_open),
    holds: api(holds),
    turn_list: api(turn_list),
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
