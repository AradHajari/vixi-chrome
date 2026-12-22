// The AI cursor's words and aim: turns a tool call ("click ref e5", "type into the Email field", "scroll down") into
// the plain-language label next to the cursor and the point it glides to (page/overlay.ts, op "cursor").
//
// Labels are a table key + one argument; the page localises them (overlay-i18n.ts CURSOR_STRINGS). The argument is only
// ever an element's accessible NAME (label, aria-label, visible text, placeholder), a host name or a key name. Never typed
// text, a field's value, a URL path or query, or anything from a password / card / one-time-code field.
import type { ToolArgs } from "../dispatcher";
import type { CursorAction } from "../../page/overlay";
import type { CursorKey } from "../../page/overlay-i18n";
import type { ToolDeps } from "./common";
import { agentCall, frameOf } from "./page";
import { toTopCoords } from "./frames";
import { sleep } from "./tabs";

export type CursorKind =
  "click" | "type" | "hover" | "drag" | "scroll" | "press" | "navigate" | "select";

export interface Aim {
  labelKey: CursorKey;
  labelArg?: string;
  dir?: "up" | "down";
}

const MAX_NAME = 40;
/** The longest the real input waits for the cursor to arrive (the glide is 260-450 ms; a drag adds its second leg). */
export const MAX_GLIDE_MS = 800;
/** Short cap for intermediate/batched pointer steps so active-tab batches stay brisk while still gliding visibly. */
export const BATCH_GLIDE_CAP_MS = 90;

/** One line, no control characters, at most `max` characters (an ellipsis marks the cut). Empty for non-strings. */
export function clipName(v: unknown, max = MAX_NAME): string {
  if (typeof v !== "string") return "";
  const s = v
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A name that looks like a credential (a long unbroken token, a JWT, an API key): never shown. */
function looksSecret(s: string): boolean {
  return (
    /(^|\s)(sk-|pk_|ghp_|xox[bap]-|eyJ)[\w-]{8,}/.test(s) ||
    /(^|\s)[A-Za-z0-9_+/=-]{28,}(\s|$)/.test(s)
  );
}

/** An element's name for a label, or "" when it should stay out of it. */
export function safeName(name: unknown, secret?: unknown): string {
  if (secret === "hidden") return "";
  const n = clipName(name);
  return n && !looksSecret(n) ? n : "";
}

/** The host of a URL for "Opening github.com" (no scheme, "www.", path, query or credentials). */
export function hostLabel(url: unknown): string {
  if (typeof url !== "string" || !url.trim()) return "";
  let raw = url.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = `https://${raw}`;
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return "";
    return clipName(u.hostname.replace(/^www\./, ""));
  } catch {
    return "";
  }
}

export interface Target {
  name?: unknown;
  secret?: unknown;
}

/** The label for one tool call. `args` are the tool's own arguments (browser.scroll: direction / to / dy; browser.press: key ...). */
export function cursorLabel(kind: CursorKind, args: ToolArgs, target: Target = {}): Aim {
  const name = safeName(target.name, target.secret);
  const arg = (key: CursorKey, anyKey: CursorKey): Aim =>
    name ? { labelKey: key, labelArg: name } : { labelKey: anyKey };
  switch (kind) {
    case "click":
      if (args.double === true) return arg("dblclick", "dblclickAny");
      if (args.button === "right") return arg("rightclick", "rightclickAny");
      return arg("click", "clickAny");
    case "select":
      return arg("select", "selectAny");
    case "hover":
      return arg("hover", "hoverAny");
    case "drag":
      return arg("drag", "dragAny");
    case "type":
      // The field's name, or only "Password" for a password field: never what is typed.
      if (target.secret === "password") return { labelKey: "typePw" };
      return arg("type", "typeAny");
    case "scroll": {
      const to =
        typeof args.to === "string"
          ? args.to
          : typeof args.direction === "string"
            ? args.direction
            : "";
      const dy = typeof args.dy === "number" ? args.dy : 0;
      if (/^top$/i.test(to)) return { labelKey: "scrollTop", dir: "up" };
      if (/^bottom$/i.test(to)) return { labelKey: "scrollBottom", dir: "down" };
      if (/^up$/i.test(to) || (!to && dy < 0)) return { labelKey: "scrollUp", dir: "up" };
      return { labelKey: "scrollDown", dir: "down" };
    }
    case "press": {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      const last = key.split("+").pop() ?? "";
      // A single character may be part of something typed: say "a key", not which.
      if (!key || [...last].length <= 1) return { labelKey: "pressAny" };
      return { labelKey: "press", labelArg: clipName(key) };
    }
    case "navigate": {
      const action = typeof args.action === "string" ? args.action : "";
      if (action === "back") return { labelKey: "back" };
      if (action === "forward") return { labelKey: "forward" };
      if (action === "reload") return { labelKey: "reload" };
      const host = hostLabel(args.url);
      return host ? { labelKey: "open", labelArg: host } : { labelKey: "openAny" };
    }
  }
}

const ACTION: Record<CursorKind, CursorAction> = {
  click: "click",
  select: "click",
  type: "type",
  hover: "hover",
  drag: "drag",
  scroll: "scroll",
  press: "move",
  navigate: "move",
};
/** Of these only a mouse action moves the cursor to the target; the rest is a status at rest in the corner (page/overlay.ts). */
function mouseAction(kind: CursorKind, args: ToolArgs): CursorAction {
  if (kind === "click" && args.double === true) return "dblclick";
  if (kind === "click" && args.button === "right") return "rightclick";
  return ACTION[kind];
}

/** The page agent's `resolve` answer for an element. */
export interface Resolved {
  x: number;
  y: number;
  width: number;
  height: number;
  in_viewport: boolean;
  covered: string | null;
  name?: unknown;
  secret?: unknown;
}

/** Where (top-frame viewport CSS px) and what an `{ref}` / `{selector}` / `{x, y}` spec points at; null when it points at nothing yet. */
async function locate(
  tabId: number,
  spec: Record<string, unknown>,
  scroll: boolean,
): Promise<{ x: number; y: number; target: Target; resolved?: Resolved } | null> {
  if (spec.ref != null || spec.selector) {
    const { frameId, args: fa } = frameOf(spec);
    const r = await agentCall<Resolved>(
      tabId,
      "resolve",
      { ref: fa.ref, selector: fa.selector, scroll },
      frameId,
    );
    if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) return null;
    const p = frameId ? await toTopCoords(tabId, frameId, r.x, r.y) : { x: r.x, y: r.y };
    return { x: p.x, y: p.y, target: { name: r.name, secret: r.secret }, resolved: r };
  }
  if (typeof spec.x === "number" && typeof spec.y === "number")
    return { x: spec.x, y: spec.y, target: {} };
  return null;
}

export interface AimOpts {
  /** The spec of the point when it is not in `args` itself (browser.drag: args.from). */
  spec?: unknown;
  /** Where a drag ends (spec of the second point). */
  to?: unknown;
  /** Scroll the element into view first (default true; browser.scroll leaves the page where it is). */
  scrollTo?: boolean;
  /** Wait for the cursor to arrive before the real input (default true). */
  wait?: boolean;
  /** Cap the wait in ms (defaults to MAX_GLIDE_MS). */
  maxWaitMs?: number;
  signal?: AbortSignal;
}

/**
 * Shows the AI cursor for one call and, by default, waits until it has arrived, so the real click / typing lands as the
 * ripple does. Never fails the tool: the cursor is decoration, and a page that cannot show it just does not.
 *
 * Resolves with the element it resolved (`{ref}` / `{selector}`, top-frame coordinates) when nothing waited since, so the
 * action can use it instead of resolving again; null when the action should resolve it itself.
 */
export async function aim(
  d: ToolDeps,
  tabId: number,
  kind: CursorKind,
  args: ToolArgs,
  o: AimOpts = {},
): Promise<Resolved | null> {
  try {
    if (d.workspace.stateOf(tabId) !== "active") return null;
    const spec = (o.spec ?? args) as Record<string, unknown>;
    const at =
      spec && typeof spec === "object"
        ? await locate(tabId, spec, o.scrollTo !== false).catch(() => null)
        : null;
    let to =
      o.to && typeof o.to === "object"
        ? await locate(tabId, o.to as Record<string, unknown>, false).catch(() => null)
        : null;
    // A drag by an offset (dx / dy) ends that far from where it starts.
    if (
      !to &&
      at &&
      kind === "drag" &&
      (typeof args.dx === "number" || typeof args.dy === "number")
    ) {
      to = {
        x: at.x + (typeof args.dx === "number" ? args.dx : 0),
        y: at.y + (typeof args.dy === "number" ? args.dy : 0),
        target: {},
      };
    }
    const l = cursorLabel(kind, args, at?.target);
    const ms = await d.workspace.cursor(tabId, {
      action: mouseAction(kind, args),
      labelKey: l.labelKey,
      ...(l.labelArg ? { labelArg: l.labelArg } : {}),
      ...(l.dir ? { dir: l.dir } : {}),
      ...(at ? { x: at.x, y: at.y } : {}),
      ...(to ? { to: { x: to.x, y: to.y } } : {}),
    });
    // The glide is for a user watching; nobody sees it in a background tab, so the action does not wait for it.
    const shown =
      ms > 0 &&
      (await chrome.tabs.get(tabId).then(
        (t) => t.active,
        () => false,
      ));
    if (shown && o.wait !== false) {
      await sleep(Math.min(ms, o.maxWaitMs ?? MAX_GLIDE_MS), o.signal);
      return null; // the page had time to move
    }
    return at?.resolved ? { ...at.resolved, x: at.x, y: at.y } : null;
  } catch (e) {
    if (o.signal?.aborted) throw e; // Stop / Take over while waiting: the call ends
    return null;
  }
}

/** The steps with no pointer: the label says what Vixi is doing and the cursor rests in the corner for as long as the step runs. */
export const LOOK_LABEL: Record<string, CursorKey> = {
  "browser.snapshot": "reading",
  "browser.text": "reading",
  "browser.screenshot": "viewing",
  "browser.dom": "looking",
  "browser.find": "searching",
  // A script may change the page as well as read it.
  "browser.evaluate": "working",
  "browser.wait": "waiting",
  "browser.upload": "upload",
  "browser.console": "checking",
  "browser.errors": "checking",
  "browser.network": "checking",
  "browser.dialog": "working",
};
const LOOK_EVERY_MS = 1500;
/** A step with a pointer or keys that is still running after this long says "Still working…". */
export const STILL_AFTER_MS = 4000;

/**
 * Shows "Reading the page" / "Viewing the page" ... at the cursor's rest in the corner for as long as the step runs (the overlay
 * fades it a few seconds after the last message, so it is repeated while the step lasts; after about 4 s it says "Still working…"). Returns the function that ends it. Decoration:
 * never fails the tool.
 */
export function look(d: ToolDeps, tabId: number, key: CursorKey): () => void {
  const show = () => {
    if (d.workspace.stateOf(tabId) !== "active") return;
    void d.workspace.cursor(tabId, { action: "move", labelKey: key }).catch(() => undefined);
  };
  try {
    show();
  } catch {
    /* decoration */
  }
  const timer = setInterval(() => {
    try {
      show();
    } catch {
      /* decoration */
    }
  }, LOOK_EVERY_MS);
  return () => clearInterval(timer);
}

/** For a step that sets its own label (click, type, scroll ...): after STILL_AFTER_MS it says "Still working…" at rest, repeated while it lasts. */
export function stillWorking(d: ToolDeps, tabId: number): () => void {
  let every: ReturnType<typeof setInterval> | null = null;
  const show = () => {
    try {
      if (d.workspace.stateOf(tabId) === "active")
        void d.workspace
          .cursor(tabId, { action: "move", labelKey: "stillWorking" })
          .catch(() => undefined);
    } catch {
      /* decoration */
    }
  };
  const first = setTimeout(() => {
    show();
    every = setInterval(show, LOOK_EVERY_MS);
  }, STILL_AFTER_MS);
  return () => {
    clearTimeout(first);
    if (every) clearInterval(every);
  };
}
