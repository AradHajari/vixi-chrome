// What the agent's cursor and bar show for a tool call (page/overlay.ts). The cursor goes to what an action is for, before
// the real input does, and says what happens there; a step that points nowhere (reading, waiting) is said in the bar.
//
// Labels are a table key + one argument; the page localises them (overlay-i18n.ts CURSOR_STRINGS). The argument is only
// ever an element's accessible NAME (label, aria-label, visible text, placeholder), a host name or a key name. Never typed
// text, a field's value, a URL path or query, or anything from a password / card / one-time-code field.
import type { ToolArgs } from "../dispatcher";
import type { CursorAction } from "../../page/overlay";
import type { CursorKey } from "../../page/overlay-i18n";
import type { Scope, ToolDeps } from "./common";
import { sleep } from "./tabs";

export type CursorKind =
  "click" | "type" | "hover" | "drag" | "scroll" | "press" | "navigate" | "select" | "upload";

export interface Aim {
  labelKey: CursorKey;
  labelArg?: string;
  dir?: "up" | "down";
}

const MAX_NAME = 40;
/** The longest the real input waits for the cursor to arrive (the glide is 260-450 ms). */
export const MAX_GLIDE_MS = 800;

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

const isDouble = (args: ToolArgs) => args.double === true || args.clicks === 2;

/** What an action is for: its point in the tab, if it has one, and its name. */
export interface Target {
  x?: number;
  y?: number;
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
      if (isDouble(args)) return arg("dblclick", "dblclickAny");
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
    case "upload":
      return { labelKey: "upload" };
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
  upload: "move",
};
function mouseAction(kind: CursorKind, args: ToolArgs): CursorAction {
  if (kind === "click" && isDouble(args)) return "dblclick";
  if (kind === "click" && args.button === "right") return "rightclick";
  return ACTION[kind];
}

/**
 * Sends the cursor to `at` (without a point: it stays where it is) and waits until it has arrived, so that the real input
 * lands where the user sees the cursor. Answers whether it waited: the page may have changed meanwhile. In a tab nobody is
 * looking at there is nothing to wait for. Never fails the call: a page that cannot show the cursor just does not.
 */
export async function aim(
  { d, t, ctx, signal }: Scope,
  kind: CursorKind,
  args: ToolArgs,
  at: Target | null = null,
): Promise<boolean> {
  const { labelKey, labelArg, dir } = cursorLabel(kind, args, at ?? {});
  const point = at?.x != null && at.y != null ? { x: at.x, y: at.y } : {};
  const ms = await d.workspace
    .cursor(t.id, ctx.session, {
      action: mouseAction(kind, args),
      labelKey,
      ...(labelArg ? { labelArg } : {}),
      ...(dir ? { dir } : {}),
      ...point,
      ...(ctx.batch ? { brief: true } : {}),
    })
    .catch(() => 0);
  if (!ms || at?.x == null || !(await isShown(t.id))) return false;
  await sleep(Math.min(ms, MAX_GLIDE_MS), signal);
  return true;
}

/** Tabs seen in the live preview, and until when that is known. */
const inPreview = new Map<number, number>();
export function watched(tabId: number): void {
  inPreview.set(tabId, Date.now() + 2000);
}

/** Whether the user can see the tab, in its window or in the live preview. */
export async function isShown(tabId: number): Promise<boolean> {
  if (Date.now() < (inPreview.get(tabId) ?? 0)) return true;
  inPreview.delete(tabId);
  try {
    const t = await chrome.tabs.get(tabId);
    return t.active && (await chrome.windows.get(t.windowId)).state !== "minimized";
  } catch {
    return false;
  }
}

/** How often a moving pointer moves the cursor on the page (about 25 times a second). */
const FOLLOW_MS = 40;

/** Moves the cursor along with the real pointer, if anybody can see it. */
export async function follower(
  { d, t: { id: tabId }, ctx }: Scope,
  labelKey: CursorKey,
): Promise<(p: { x: number; y: number }, force?: boolean) => void> {
  const shown = await isShown(tabId);
  let last = 0;
  return (p, force = false) => {
    const now = Date.now();
    if (!shown || (!force && now - last < FOLLOW_MS)) return;
    last = now;
    void d.workspace
      .cursor(tabId, ctx.session, { action: "drag", labelKey, x: p.x, y: p.y, live: true })
      .catch(() => 0);
  };
}

/** What the bar says for as long as a step runs that points nowhere. */
export const STATUS: Record<string, CursorKey> = {
  "browser.snapshot": "reading",
  "browser.text": "reading",
  "browser.screenshot": "viewing",
  "browser.dom": "looking",
  "browser.find": "searching",
  // A script may change the page as well as read it.
  "browser.evaluate": "working",
  "browser.wait": "waiting",
  "browser.console": "checking",
  "browser.errors": "checking",
  "browser.network": "checking",
  "browser.dialog": "working",
};
/** The page takes a status down 10 s after it was last said (this worker may have been stopped). */
const REPEAT_MS = 5000;
/** An action still running after this long says so. */
export const STILL_AFTER_MS = 4000;

/** Shows what a step is doing until the function it returns is called. An action says it at the cursor, not here. */
export function showStatus(
  d: ToolDeps,
  tabId: number,
  session: string | undefined,
  tool: string,
): () => void {
  const key = STATUS[tool] ?? "stillWorking";
  const say = (k?: CursorKey) => void d.workspace.status(tabId, session, k).catch(() => undefined);
  let said = false;
  let timer: ReturnType<typeof setTimeout>;
  const show = () => {
    said = true;
    say(key);
    timer = setTimeout(show, REPEAT_MS);
  };
  if (STATUS[tool]) show();
  else timer = setTimeout(show, STILL_AFTER_MS);
  return () => {
    clearTimeout(timer);
    if (said) say();
  };
}
