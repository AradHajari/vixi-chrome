// Helpers shared by the browser.* tool groups (index.ts, devtools.ts, extra.ts).
import { redactUrl } from "../../shared/redact";
import { type ToolArgs, type ToolContext, ToolError } from "../dispatcher";
import type { Area } from "../../page/overlay";
import type { Workspace } from "../workspace";
import { CdpDialogOpen, type CdpManager, CdpUnavailable } from "./cdp";
import { look, LOOK_LABEL, stillWorking } from "./cursor";
import { charKey, heldKeys, parseKey } from "./keymap";
import { PAGE_LOAD_FAILED_RE, agentCall, pageLoadFailed } from "./page";
import { blockReason, blockedError } from "./policy";
import { assertAllowedTab, assertScriptable, tabUrl } from "./tabs";

export const MAX_SCREENSHOT_B64 = 700_000;
export const MAX_EVAL_BYTES = 64 * 1024;

export interface ToolDeps {
  cdp: CdpManager;
  workspace: Workspace;
  allowEvaluate: () => Promise<boolean>;
  browserName: string;
}

export const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
export const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
export const tabInfo = (t: chrome.tabs.Tab | null, fallbackId: number) => ({
  tab: String(t?.id ?? fallbackId),
  url: t ? redactUrl(tabUrl(t)) : "",
  title: t?.title ?? "",
  window: t ? String(t.windowId) : undefined,
});

/** Tries the CDP path; falls back cleanly to `chrome.scripting` on CdpUnavailable. */
export async function withCdp<T>(
  cdp: CdpManager,
  tabId: number,
  viaCdp: () => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  if (!cdp.usable(tabId)) return fallback();
  try {
    return await viaCdp();
  } catch (e) {
    if (e instanceof CdpUnavailable) return fallback();
    if (e instanceof CdpDialogOpen) throw e;
    const msg = (e as Error)?.message ?? "";
    if (PAGE_LOAD_FAILED_RE.test(msg)) throw pageLoadFailed();
    if (/Cannot access|Cannot attach|chrome-extension:\/\//i.test(msg))
      throw new ToolError("restricted_url", msg);
    if (/No tab with given id/i.test(msg)) throw new ToolError("no_tab", msg);
    throw e;
  }
}

const INPUT_SETTLE_MS = 600;
const KEEP_BUSY_MS = 2000;

/** The rectangle a stroke stays in. */
export const strokeArea = (points: { x: number; y: number }[]): Area => ({
  left: Math.min(...points.map((p) => p.x)),
  top: Math.min(...points.map((p) => p.y)),
  right: Math.max(...points.map((p) => p.x)),
  bottom: Math.max(...points.map((p) => p.y)),
});

/**
 * Runs `fn`, which sends real input: meanwhile the page agent does not count that input as the user's, and Vixi's bar lets
 * clicks through to the page. `areas`: where the input goes, when known, so that the bar stays usable if it is elsewhere
 * (none: the keyboard).
 */
export async function trusted<T>(
  d: ToolDeps,
  tabId: number,
  ms: number,
  fn: () => Promise<T>,
  areas?: Area[],
): Promise<T> {
  const dialogOpen = () => d.cdp.hasLog(tabId) && !!d.cdp.log(tabId).dialog;
  await Promise.all([
    agentCall(tabId, "busy", { ms }).catch(() => undefined),
    d.workspace.lock(tabId, true, areas),
  ]);
  const started = Date.now();
  const keep = setInterval(() => {
    if (Date.now() - started > ms - KEEP_BUSY_MS && !dialogOpen())
      void agentCall(tabId, "busy", { ms: KEEP_BUSY_MS * 2 }).catch(() => undefined);
  }, KEEP_BUSY_MS);
  try {
    return await fn();
  } finally {
    clearInterval(keep);
    if (!dialogOpen()) {
      await Promise.all([
        agentCall(tabId, "busy", { ms: INPUT_SETTLE_MS }).catch(() => undefined),
        d.workspace.lock(tabId, false, areas),
      ]);
    }
  }
}

/** Fails a tool that only the debugger can do, saying when it can be used again. */
export function needsDebugger(cdp: CdpManager, tabId: number, tool: string): never {
  const s = Math.ceil(cdp.blockedFor(tabId) / 1000);
  throw new ToolError(
    "not_allowed",
    `${tool} needs Chrome's debugger on this tab, and ${s ? `it was just detached (Chrome's debugging bar was dismissed, or another debugger has the tab). It can be used again in ${s} s` : "it is not available"}`,
  );
}

/** How long to wait for what an action sets off. Between batch steps only a moment: the next step waits for its own target. */
export const settleFor = (s: Scope, ms: number) => (s.ctx.batch?.more ? STEP_SETTLE_MS : ms);
const STEP_SETTLE_MS = 50;

/**
 * Runs `act` with the modifier keys held down. The keys are really pressed: some editors watch the Shift key itself and
 * not the flag on the mouse events. They are let go also when `act` fails.
 */
export async function withKeysHeld<T>(
  cdp: CdpManager,
  tabId: number,
  modifiers: number,
  act: () => Promise<T>,
): Promise<T> {
  const keys = heldKeys(modifiers);
  try {
    for (const k of keys) await cdp.send(tabId, "Input.dispatchKeyEvent", k.down);
    return await act();
  } finally {
    for (const k of keys.reverse())
      await cdp.send(tabId, "Input.dispatchKeyEvent", k.up).catch(() => undefined);
  }
}

/** `clicks` 1-3 (double = 2); `modifiers` is a CDP bitmask (keymap.modMask) held for the whole click. */
export async function cdpClick(
  cdp: CdpManager,
  tabId: number,
  x: number,
  y: number,
  button: string,
  double: boolean,
  clicks = 0,
  modifiers = 0,
): Promise<void> {
  const b = button === "right" ? "right" : button === "middle" ? "middle" : "left";
  const buttons = b === "left" ? 1 : b === "right" ? 2 : 4;
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
    buttons: 0,
    modifiers,
  });
  const n = clicks >= 1 ? Math.min(3, Math.floor(clicks)) : double ? 2 : 1;
  for (let i = 1; i <= n; i++) {
    await cdp.send(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: b,
      buttons,
      clickCount: i,
      modifiers,
    });
    await cdp.send(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: b,
      buttons: 0,
      clickCount: i,
      modifiers,
    });
  }
}

export async function cdpWheel(
  cdp: CdpManager,
  tabId: number,
  x: number,
  y: number,
  dx: number,
  dy: number,
): Promise<void> {
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x,
    y,
    deltaX: dx,
    deltaY: dy,
  });
}

export function keySequence(key: string): string[] {
  const k = String(key ?? "");
  return k.trim() && /\s/.test(k.trim()) ? k.trim().split(/\s+/) : [k];
}

export function scriptPlan(src: string, asBody = false): { expression: string; repl: boolean } {
  if (asBody) return { expression: `(async()=>{${src}\n})()`, repl: false };
  return { expression: src, repl: /\bawait\b/.test(src) };
}

export const isIllegalReturn = (description: string | undefined) =>
  /^SyntaxError: Illegal return statement/.test(description ?? "");

export async function cdpPress(cdp: CdpManager, tabId: number, spec: string): Promise<void> {
  const k = parseKey(spec);
  await cdp.send(tabId, "Input.dispatchKeyEvent", k.down);
  await cdp.send(tabId, "Input.dispatchKeyEvent", k.up);
}

export async function cdpType(cdp: CdpManager, tabId: number, text: string): Promise<void> {
  if (text.length > 64) {
    await cdp.send(tabId, "Input.insertText", { text });
    return;
  }
  for (const ch of text) {
    if (ch === "\n") {
      await cdpPress(cdp, tabId, "Enter");
      continue;
    }
    const d = charKey(ch);
    const base = {
      key: d.key,
      code: d.code,
      windowsVirtualKeyCode: d.keyCode,
      nativeVirtualKeyCode: d.keyCode,
    };
    await cdp.send(tabId, "Input.dispatchKeyEvent", {
      ...base,
      type: "keyDown",
      text: ch,
      unmodifiedText: ch,
    });
    await cdp.send(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }
}

export function capJson(value: unknown): { value: unknown; truncated?: boolean } {
  let json: string;
  try {
    json = JSON.stringify(value) ?? "null";
  } catch {
    return { value: String(value) };
  }
  if (json.length <= MAX_EVAL_BYTES) return { value: value === undefined ? null : value };
  return { value: json.slice(0, MAX_EVAL_BYTES), truncated: true };
}

export function assertNotCovered(covered: unknown, force: unknown): void {
  if (typeof covered === "string" && covered && force !== true) {
    throw new ToolError(
      "covered",
      `covered by ${covered}: close or scroll past it first (or, if the page re-rendered, take a new snapshot: the ref may be stale), or pass force: true to act anyway`,
    );
  }
}

export function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export type { ToolArgs, ToolContext };

// ------------------------------------------------------------------ shared wrapper for tab-scoped tools

export interface Scope {
  t: chrome.tabs.Tab & { id: number };
  signal: AbortSignal;
  ctx: ToolContext;
  d: ToolDeps;
}

export interface TabToolOpts {
  /** May run on a page extensions cannot script (closing it, waiting). */
  restricted?: boolean;
  /** Does not count as using the tab: no indicator, no debugger. */
  noAttach?: boolean;
  /** Leaves out `user_activity`. */
  noActivity?: boolean;
  /** May run while an alert / confirm / prompt is open. */
  dialogOk?: boolean;
  /** browser.close: a tab Vixi opened may be closed even when it ended up on a blocked address. */
  closeOwn?: boolean;
  /** Shows no status label at the cursor. */
  quiet?: boolean;
}

export const dialogError = (dlg: { type: string; message: string }) =>
  new ToolError(
    "dialog_open",
    `A ${dlg.type} dialog is open on this tab: ${JSON.stringify(dlg.message.slice(0, 300))}. Call chrome_dialog (accept or dismiss) before doing anything else on this tab.`,
  );

/**
 * What every tool that works in a tab has in common: find the tab, check that its address and the user allow it, show the
 * indicator, end when the user presses Stop, check the address again afterwards, and say what the user did meanwhile.
 */
export function tabTool(
  d: ToolDeps,
  name: string,
  o: TabToolOpts,
  fn: (args: ToolArgs, s: Scope) => Promise<unknown>,
): (args: ToolArgs, ctx: ToolContext) => Promise<unknown> {
  return async (args, ctx) => {
    const raw = await d.workspace.resolveTab(args.tab);
    if (!o.restricted) assertScriptable(raw);
    const t = raw as chrome.tabs.Tab & { id: number };
    if (!(o.closeOwn && (await d.workspace.ownedIds()).has(t.id))) assertAllowedTab(t);
    if (!o.dialogOk && d.cdp.hasLog(t.id) && d.cdp.log(t.id).dialog)
      throw dialogError(d.cdp.log(t.id).dialog!);
    if (ctx.signal.aborted) throw ctx.signal.reason; // paused or cancelled meanwhile: do not take the tab again
    if (!o.closeOwn) await d.workspace.setCurrent(t.id);
    const link = d.workspace.link(t.id, ctx.signal, {
      abortOnClose: !o.closeOwn && name !== "browser.handoff",
    });
    let endLook: (() => void) | undefined;
    try {
      if (o.noAttach) await d.workspace.assertAllowed(t.id);
      else await d.workspace.enter(t.id);
      if (link.signal.aborted) throw link.signal.reason; // Stop, while the tab was being taken

      const lookKey = LOOK_LABEL[name];
      const quiet =
        o.quiet ||
        (name === "browser.dom" && args.mode === "box") ||
        name === "browser.draw" ||
        o.noAttach;
      if (!quiet) endLook = lookKey ? look(d, t.id, lookKey) : stillWorking(d, t.id);
      const res = await Promise.race([
        fn(args, { t, signal: link.signal, ctx, d }),
        aborted(link.signal),
      ]);
      if (!o.closeOwn) {
        const now = await chrome.tabs.get(t.id).catch(() => null);
        if (now) assertAllowedTab(now);
      }
      return o.noActivity ? res : await decorate(d, t.id, res);
    } catch (e) {
      if (e instanceof CdpDialogOpen) throw dialogError(e.dialog);
      throw e;
    } finally {
      endLook?.();
      link.done();
      d.workspace.leave(t.id);
    }
  };
}

/** Adds `dialog_open` and `user_activity` to an object result. */
export async function decorate(d: ToolDeps, tabId: number, res: unknown): Promise<unknown> {
  if (!res || typeof res !== "object" || Array.isArray(res)) return res;
  const out = res as Record<string, unknown>;
  const dlg = d.cdp.hasLog(tabId) ? d.cdp.log(tabId).dialog : null;
  if (dlg) {
    out.dialog_open = {
      type: dlg.type,
      message: dlg.message.slice(0, 500),
      default_prompt: dlg.defaultPrompt,
      next: "call chrome_dialog with action accept or dismiss",
    };
    return out;
  }
  if (out.tab_closed) return out;
  try {
    const a = await agentCall<{
      changed: boolean;
      count: number;
      kinds: Record<string, number>;
      last_target: string;
      age_ms: number | null;
      url: string;
      title: string;
    }>(tabId, "activity", { reset: true });
    if (a.changed) {
      out.user_activity = {
        events: a.count,
        kinds: a.kinds,
        last_target: a.last_target,
        seconds_ago: a.age_ms != null ? Math.round(a.age_ms / 1000) : null,
        note: "The user used this tab since your last call (typing, clicking or scrolling). Their changes are in the page now: re-read it (chrome_snapshot) before relying on earlier refs or values, and do not undo what they did.",
      };
    }
  } catch {
    /* page between documents, or restricted */
  }
  return out;
}

/** Closes a tab and forgets it now: the result of this call must not still list it. */
export async function closeTab(d: ToolDeps, tabId: number): Promise<void> {
  await chrome.tabs.remove(tabId);
  await d.workspace.onTabRemoved(tabId);
  d.cdp.forget(tabId);
}

/**
 * Handles a navigation that landed on the paired server's origin or a metadata address:
 * closes a tab Vixi just opened (or navigates an existing tab to about:blank) and throws `blocked_url`.
 */
export async function leaveBlocked(
  d: ToolDeps,
  t: chrome.tabs.Tab | null,
  tabId: number,
  opened: boolean,
): Promise<void> {
  const reason = blockReason(t?.url) ?? blockReason(t?.pendingUrl);
  if (!reason) return;
  if (opened) {
    await closeTab(d, tabId).catch(() => undefined);
  } else {
    await chrome.tabs.update(tabId, { url: "about:blank" }).catch(() => undefined);
  }
  throw blockedError(reason);
}
