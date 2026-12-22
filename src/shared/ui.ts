// Status panel shared by the popup and the welcome/options page. No framework: a tiny h() helper.
import type { Request, Status } from "./types";
import { STATUS_KEY } from "./types";
import { STRINGS, type Tone, connectionView } from "./view";
import {
  clearPairingDraft,
  parsePairingInput,
  readPairingDraft,
  writePairingDraft,
} from "./pairing";

const onLine = () => (typeof navigator === "undefined" ? true : navigator.onLine);
let pairingDraft = { serverUrl: "", code: "" };
let pairingDraftEdited = false;
let latestRendered: { root: HTMLElement; status: Status; compact: boolean } | null = null;
void readPairingDraft().then((draft) => {
  if (!pairingDraftEdited) pairingDraft = draft;
  if (latestRendered)
    renderStatus(latestRendered.root, latestRendered.status, { compact: latestRendered.compact });
});

type Child = Node | string | null | undefined | false | Child[];

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function")
      el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  const add = (c: Child) => {
    if (c == null || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c);
  };
  children.forEach(add);
  return el;
}

export async function send(req: Request): Promise<Status> {
  const r = (await chrome.runtime.sendMessage(req)) as Status | { error: string };
  if (r && "error" in r && !("phase" in r)) throw new Error(r.error);
  return r as Status;
}

export function host(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Calls `render` with the current status and again whenever it changes (each change arrives by message and by storage). */
export function watchStatus(render: (s: Status) => void) {
  let last = "";
  const changed = (s: Status) => {
    const key = JSON.stringify(s);
    if (key === last) return;
    last = key;
    render(s);
  };
  chrome.runtime.onMessage.addListener((m: { type?: string; status?: Status }) => {
    if (m?.type === "statusChanged" && m.status) changed(m.status);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes[STATUS_KEY]?.newValue)
      changed(changes[STATUS_KEY].newValue as Status);
  });
  void send({ type: "status" }).then(changed, () => undefined);
}

const dot = (tone: Tone) =>
  h("span", { class: tone === "neutral" ? "dot" : `dot dot-${tone}`, "aria-hidden": "true" });

// Static, trusted SVG paths only (never page or server text).
const ICONS: Record<string, string> = {
  check: '<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>',
  browser: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M2 6h12"/>',
  key: '<circle cx="5.5" cy="10.5" r="2.5"/><path d="M7.3 8.7 13 3M11 5l1.5 1.5"/>',
  phone: '<rect x="4.5" y="1.5" width="7" height="13" rx="1.8"/><path d="M7.3 12.3h1.4"/>',
  pause: '<path d="M6 4v8M10 4v8"/>',
  cursor: '<path d="M4 2.5 12 8l-3.6.7L10.5 13l-1.6.8-2.1-4.3L4 12z"/>',
};

export function icon(name: string, cls = ""): HTMLElement {
  const el = document.createElement("span");
  el.className = cls;
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = `<svg viewBox="0 0 16 16" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="${name === "check" ? 2 : 1.5}" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] ?? ICONS.browser}</svg>`;
  return el;
}

/** Vixi the mascot, the whole figure (never cropped, never used as the logo). Decorative. */
export function vixi(pose: string, size: number, float = false): HTMLImageElement {
  return h("img", {
    class: `vixi${float ? " vixi-float" : ""}`,
    src: `assets/vixi-${pose}.webp`,
    alt: "",
    "aria-hidden": "true",
    width: size,
    height: size,
    draggable: "false",
  });
}

/** One row of a grouped list: icon tile, title + optional detail, then whatever sits at the end. */
function row(
  glyph: string,
  title: Child,
  detail: Child,
  tail: Child,
  attrs: Record<string, unknown> = {},
): HTMLElement {
  return h(
    "div",
    { class: "group-row", ...attrs },
    h("span", { class: "tile" }, icon(glyph)),
    h(
      "span",
      { class: "group-text" },
      h("span", { class: "group-title truncate" }, title),
      detail ? h("span", { class: "group-detail" }, detail) : null,
    ),
    tail,
  );
}

/** The state beside the logo: a dot and a few words. `id="state"` once the browser is connected (the e2e tests read it). */
export function statusLine(s: Status): HTMLElement {
  const v = connectionView(s, onLine());
  // `id="state"` once the browser is paired (the e2e tests read it); the signed-out and pairing lines have none.
  const paired = v.state !== "signedout" && v.state !== "pairing";
  return h("p", { class: "status-line", id: paired ? "state" : undefined }, dot(v.tone), v.line);
}

/** The popup header: the logo stays, the state beside it follows the connection. */
export function renderHeader(root: HTMLElement, s: Status) {
  root.querySelector(".status-line")?.replaceWith(statusLine(s));
}

/**
 * Renders the status panel into `root`. Element ids are what the e2e tests and the options page rely on.
 * `compact` is the options page: no mascot, and the state badge sits in the row (the popup shows it in its header).
 */
export function renderStatus(root: HTMLElement, s: Status, opts: { compact?: boolean } = {}) {
  const prev = latestRendered?.root === root ? latestRendered.status : null;
  latestRendered = { root, status: s, compact: !!opts.compact };
  // Rebuilding the panel would take the user's focus and half-pressed buttons with it: change only what changed.
  const typing = root.querySelector("#pair-form")?.contains(document.activeElement);
  if (prev && typing && sameForm(prev, s)) return;
  if (prev && root.hasChildNodes() && onlyActivityChanged(prev, s)) {
    const next = activityRow(s);
    const cur = root.querySelector("#activity");
    if (cur && next) cur.replaceWith(next);
    else if (cur) cur.remove();
    else if (next) root.querySelector(".group > .group-row")?.after(next);
    return;
  }
  const busy = (btn: HTMLButtonElement, fn: () => Promise<unknown>) => async () => {
    btn.disabled = true;
    try {
      await fn();
    } finally {
      btn.disabled = false;
    }
  };
  const nodes: Node[] = [];
  if (s.offer && s.phase !== "pairing") nodes.push(offerCard(s.offer, busy));
  if (s.phase === "unpaired" || s.phase === "revoked") {
    const v = connectionView(s, onLine());
    const why = s.error ?? (s.phase === "revoked" ? v.next : null);
    if (why)
      nodes.push(
        h(
          "p",
          {
            class: `notice${s.phase === "revoked" ? "" : " notice-danger"} vx-rise`,
            id: "notice",
            role: "alert",
          },
          why,
        ),
      );
    if (!opts.compact && !s.offer) {
      nodes.push(
        h(
          "div",
          { class: "hero vx-rise" },
          vixi("devices", 96, true),
          h("h2", { class: "hero-title" }, "Let Vixi use this browser"),
          h("p", {}, STRINGS.signedoutNext),
        ),
      );
    }
    if (s.offer && !opts.compact) {
      nodes.push(
        h(
          "details",
          { class: "manual-pair" },
          h("summary", {}, "Enter server & code manually"),
          pairForm(s, busy, false, s.offer),
        ),
      );
    } else if (!s.offer) nodes.push(pairForm(s, busy, !!opts.compact));
  } else if (s.phase === "pairing") {
    nodes.push(
      h(
        "div",
        { class: "group" },
        row(
          "key",
          `Connecting to ${host(s.server)}…`,
          null,
          h("span", { class: "spinner", role: "img", "aria-label": "Working" }),
        ),
      ),
    );
  } else {
    const v = connectionView(s, onLine());
    const st = { text: v.line, tone: v.tone };
    nodes.push(h("p", { class: "label", id: "state-title" }, v.title));
    const toggle = h("input", {
      type: "checkbox",
      id: "pause",
      checked: s.paused,
    }) as HTMLInputElement;
    toggle.addEventListener(
      "change",
      () => void send({ type: "setPaused", paused: toggle.checked }),
    );
    nodes.push(
      h(
        "div",
        { class: "group" },
        h(
          "div",
          { class: "group-row" },
          h("span", { class: "tile" }, icon("browser")),
          h(
            "span",
            { class: "group-text" },
            h(
              "strong",
              { class: "group-title truncate", id: opts.compact ? undefined : "device-name" },
              s.deviceName,
            ),
            h("span", { class: "group-detail truncate", title: s.server }, host(s.server)),
          ),
          opts.compact
            ? h(
                "span",
                { class: `badge${st.tone === "neutral" ? "" : ` badge-${st.tone}`}`, id: "state" },
                dot(st.tone),
                st.text,
              )
            : null,
        ),
        activityRow(s),
        h(
          "div",
          { class: "group-row" },
          h("span", { class: "tile" }, icon("pause")),
          h(
            "label",
            { class: "group-text", for: "pause" },
            h("span", { class: "group-title" }, "Pause Vixi"),
            h(
              "span",
              { class: "group-detail" },
              s.paused
                ? "Vixi cannot use this browser until you resume."
                : "Stops Vixi from using this browser.",
            ),
          ),
          h("label", { class: "switch" }, toggle, h("span", {})),
        ),
      ),
    );
    if (v.next)
      nodes.push(
        h("p", { class: v.state === "offline" ? "notice" : "caption", id: "next-step" }, v.next),
      );
    // Small capsules in one row, Disconnect apart at the end.
    const sm = opts.compact ? "" : " btn-sm";
    const disc = h(
      "button",
      { class: `btn btn-danger-outline${sm}`, id: "disconnect", type: "button" },
      "Disconnect",
    );
    // Two clicks instead of confirm(), which can close a toolbar popup.
    let armed: ReturnType<typeof setTimeout> | undefined;
    disc.addEventListener(
      "click",
      busy(disc, async () => {
        if (armed) {
          clearTimeout(armed);
          await send({ type: "disconnect" });
          return;
        }
        disc.textContent = "Click again to disconnect";
        disc.title = "You need a new pairing code to connect this browser again.";
        armed = setTimeout(() => {
          armed = undefined;
          disc.textContent = "Disconnect";
          disc.removeAttribute("title");
        }, 4000);
      }),
    );
    // Offline: retries run by themselves with a growing pause; "Reconnect" tries right now.
    const again =
      s.phase === "offline"
        ? h(
            "button",
            { class: `btn btn-secondary${sm}`, id: "reconnect", type: "button" },
            "Reconnect",
          )
        : null;
    again?.addEventListener(
      "click",
      busy(again, () => send({ type: "reconnect" })),
    );
    // "Test connection": is the line to Vixi alive right now? (it reconnects first when it is not)
    const test =
      !opts.compact && !s.paused
        ? h(
            "button",
            { class: "btn btn-secondary btn-sm", id: "test", type: "button" },
            "Test connection",
          )
        : null;
    // The result comes back in the status (every render starts from it), shown for 15 s.
    if (test && s.lastTest && Date.now() - s.lastTest.at < 15_000)
      test.textContent = s.lastTest.ok ? STRINGS.testOk : STRINGS.testFailed;
    test?.addEventListener(
      "click",
      busy(test, () => send({ type: "testConnection" })),
    );
    nodes.push(h("div", { class: "row actions" }, again, test, disc));
  }
  root.replaceChildren(...nodes);
}

/** "Vixi is using <tab>": the one row that changes on every tool call. */
function activityRow(s: Status): HTMLElement | null {
  if (!s.activity) return null;
  return row(
    "cursor",
    [
      "Vixi is using ",
      h("strong", {}, s.activity.tabTitle || s.activity.tool.replace(/^browser\./, "")),
    ],
    null,
    h("span", { class: "spinner", role: "img", "aria-label": "Working" }),
    { id: "activity" },
  );
}

const onlyActivityChanged = (a: Status, b: Status) =>
  a.phase === "online" &&
  b.phase === "online" &&
  JSON.stringify({ ...a, activity: null }) === JSON.stringify({ ...b, activity: null });

/** The same pairing form would be drawn again: nothing the user could act on changed. */
const sameForm = (a: Status, b: Status) =>
  a.phase === b.phase && a.error === b.error && a.offer?.code === b.offer?.code;

type Busy = (btn: HTMLButtonElement, fn: () => Promise<unknown>) => () => Promise<void>;

/** "Connect Vixi at <origin>?" — a page offered one-click pairing; nothing happens until the user presses Connect. */
function offerCard(offer: { server: string }, busy: Busy): HTMLElement {
  const yes = h(
    "button",
    { class: "btn btn-primary grow", id: "offer-accept", type: "button" },
    "Connect",
  );
  yes.addEventListener(
    "click",
    busy(yes, async () => {
      const result = await send({ type: "acceptOffer" });
      if (paired(result)) {
        pairingDraft = { serverUrl: "", code: "" };
        pairingDraftEdited = true;
        await clearPairingDraft();
      }
      return result;
    }),
  );
  const no = h(
    "button",
    { class: "btn btn-secondary grow", id: "offer-dismiss", type: "button" },
    "Not now",
  );
  no.addEventListener(
    "click",
    busy(no, () => send({ type: "dismissOffer" })),
  );
  return h(
    "div",
    { class: "card stack vx-rise", id: "offer" },
    h("p", {}, "Connect Vixi at ", h("strong", { dir: "ltr" }, host(offer.server)), "?"),
    h(
      "p",
      { class: "caption" },
      "The program at that address will be able to see and use this browser's tabs. Only continue if you just asked your agent to connect Chrome.",
    ),
    h("div", { class: "row" }, no, yes),
  );
}

/** A pair call that went through: a successful one answers "connecting" (the socket opens after), never "unpaired". */
const paired = (r: Status) =>
  r.phase === "pairing" || r.phase === "connecting" || r.phase === "online";

/** Manual pairing: the server address plus the one-time code from chrome_connect. */
function pairForm(
  s: Status,
  busy: Busy,
  compact: boolean,
  offer?: { server: string; code: string },
): HTMLElement {
  const server = h("input", {
    class: "input",
    type: "url",
    id: "pair-server",
    placeholder: "Paste connection link or server URL",
    value: offer?.server || pairingDraft.serverUrl || s.server || "",
    "aria-label": "Vixi server address",
    autocomplete: "url",
  }) as HTMLInputElement;
  const code = h("input", {
    class: "input",
    type: "text",
    id: "pair-code",
    placeholder: "Paste connection link or code, e.g. VX7-K2Q9",
    value: offer?.code || pairingDraft.code || "",
    maxlength: "2048", // a whole connection link may be pasted here
    "aria-label": "Pairing code",
    autocomplete: "one-time-code",
    spellcheck: "false",
  }) as HTMLInputElement;
  const btn = h(
    "button",
    { class: `btn btn-primary${compact ? "" : " btn-block"}`, id: "connect", type: "submit" },
    "Connect",
  );
  const form = h("form", { class: "stack", id: "pair-form" }, server, code, btn);
  const persist = () => {
    const parsed = parsePairingInput(server.value) ?? parsePairingInput(code.value);
    if (parsed) {
      if (parsed.server) server.value = parsed.server;
      if (parsed.code) code.value = parsed.code;
    }
    pairingDraft = { serverUrl: server.value, code: code.value };
    pairingDraftEdited = true;
    void writePairingDraft(pairingDraft);
  };
  server.addEventListener("input", persist);
  code.addEventListener("input", persist);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void busy(btn, async () => {
      const result = await send({ type: "pair", server: server.value, code: code.value });
      if (paired(result)) {
        pairingDraft = { serverUrl: "", code: "" };
        pairingDraftEdited = true;
        await clearPairingDraft();
      }
      return result;
    })();
  });
  return form;
}
