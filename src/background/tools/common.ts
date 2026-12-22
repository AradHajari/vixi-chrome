// Helpers shared by the browser.* tool groups (index.ts, devtools.ts, extra.ts).
import { redactUrl } from "../../shared/redact";
import { type ToolArgs, type ToolContext, ToolError } from "../dispatcher";
import type { Workspace } from "../workspace";
import { CdpDialogOpen, type CdpManager, CdpUnavailable } from "./cdp";
import { look, LOOK_LABEL, stillWorking } from "./cursor";
import { charKey, parseKey } from "./keymap";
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

/** Marks upcoming trusted input as Vixi's (not the user's) and makes the overlay pill click-through meanwhile. */
export async function trusted<T>(
  d: ToolDeps,
  tabId: number,
  ms: number,
  fn: () => Promise<T>,
  ctx?: ToolContext,
): Promise<T> {
  // An enclosing batch already holds the busy + click-through lock on this tab.
  if (ctx?.batch?.trustedTabId === tabId) return fn();
  const dialogOpen = () => d.cdp.hasLog(tabId) && !!d.cdp.log(tabId).dialog;
  await agentCall(tabId, "busy", { ms }).catch(() => undefined);
  await d.workspace.lock(tabId, true);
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
      await agentCall(tabId, "busy", { ms: INPUT_SETTLE_MS }).catch(() => undefined);
      await d.workspace.lock(tabId, false);
    }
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
  /** Tab may be a restricted URL (e.g. close): skips scriptability check. */
  restricted?: boolean;
  /** Skip activating the overlay/session (bookkeeping actions like close). */
  noAttach?: boolean;
  /** Skip the post-call user-activity check (navigation / close / logs). */
  noActivity?: boolean;
  /** Tool may run while a JS dialog (alert / confirm / prompt) is open. */
  dialogOk?: boolean;
  /** browser.close: a Vixi-owned tab may still be closed even if it navigated onto a blocked URL. */
  closeOwn?: boolean;
  /** Suppress cursor status labels for this call. */
  quiet?: boolean;
}

export const dialogError = (dlg: { type: string; message: string }) =>
  new ToolError(
    "dialog_open",
    `A ${dlg.type} dialog is open on this tab: ${JSON.stringify(dlg.message.slice(0, 300))}. Call chrome_dialog (accept or dismiss) before doing anything else on this tab.`,
  );

/**
 * Resolves the target tab, enforces URL policy and user control (Stop / Take over), attaches the
 * Workspace session + indicator (never stealing focus), links abort signals, and annotates results
 * with any open dialog or user activity.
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
    const midBatchSameTab =
      !!ctx.batch && !ctx.batch.last && ctx.batch.tabId === t.id && !o.closeOwn;
    if (!o.closeOwn && !midBatchSameTab) await d.workspace.setCurrent(t.id);
    if (o.noAttach) await d.workspace.assertAllowed(t.id);
    else await d.workspace.enter(t.id);

    const link = d.workspace.link(t.id, ctx.signal, {
      abortOnClose: !o.closeOwn && name !== "browser.handoff",
    });
    if (link.signal.aborted) {
      link.done();
      throw link.signal.reason;
    }

    const lookKey = LOOK_LABEL[name];
    const quiet =
      o.quiet ||
      (name === "browser.dom" && args.mode === "box") ||
      name === "browser.draw" ||
      o.noAttach;
    const endLook = quiet ? undefined : lookKey ? look(d, t.id, lookKey) : stillWorking(d, t.id);

    try {
      const res = await Promise.race([
        fn(args, { t, signal: link.signal, ctx, d }),
        aborted(link.signal),
      ]);
      if (!o.closeOwn) {
        const now = await chrome.tabs.get(t.id).catch(() => null);
        if (now) assertAllowedTab(now);
      }
      return o.noActivity ? res : await decorate(d, t.id, res, midBatchSameTab);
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

/** Adds `dialog_open` and `user_activity` to an object result. `skipActivity` defers the IPC poll to the batch's last step. */
export async function decorate(
  d: ToolDeps,
  tabId: number,
  res: unknown,
  skipActivity = false,
): Promise<unknown> {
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
  if (out.tab_closed || skipActivity) return out;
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
    await chrome.tabs.remove(tabId).catch(() => undefined);
    await d.workspace.onTabRemoved(tabId);
    d.cdp.forget(tabId);
  } else {
    await chrome.tabs.update(tabId, { url: "about:blank" }).catch(() => undefined);
  }
  throw blockedError(reason);
}
