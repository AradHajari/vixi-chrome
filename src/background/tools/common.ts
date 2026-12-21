// Helpers shared by the browser.* tool groups (index.ts, devtools.ts, extra.ts).
import { redactUrl } from "../../shared/redact";
import { look, LOOK_LABEL, stillWorking } from "./cursor";
import { type ToolArgs, type ToolContext, ToolError } from "../hnp";
import type { VixiSession } from "../session";
import { CdpDialogOpen, type CdpManager, CdpUnavailable } from "./cdp";
import { agentCall } from "./page";
import { charKey, parseKey } from "./keymap";
import { blockReason, blockedError, isBlockedUrl } from "./policy";
import { type AgentTabs, assertAllowedTab, assertScriptable, getTab, sleep, tabUrl } from "./tabs";

export const MAX_SCREENSHOT_B64 = 700_000;
export const MAX_EVAL_BYTES = 64 * 1024;

export interface ToolDeps {
  cdp: CdpManager;
  agentTabs: AgentTabs;
  session: VixiSession;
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

export async function pageTab(args: ToolArgs): Promise<chrome.tabs.Tab & { id: number }> {
  const t = await getTab(args.tab);
  assertScriptable(t);
  return t as chrome.tabs.Tab & { id: number };
}

/** Try the debugger path; on CdpUnavailable use the fallback. */
export async function withCdp<T>(
  cdp: CdpManager,
  tabId: number,
  viaCdp: () => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  // The user cancelled Chrome's debugging bar on this tab: stop, rather than carrying on through script injection.
  if (cdp.userCancelled(tabId))
    throw new ToolError(
      "user_stopped",
      "You stopped Vixi on this tab (Chrome's debugging bar). It won't act here again for a few minutes unless you allow it.",
    );
  if (!cdp.usable(tabId)) return fallback();
  try {
    return await viaCdp();
  } catch (e) {
    if (e instanceof CdpUnavailable) return fallback();
    if (e instanceof CdpDialogOpen) throw e;
    const msg = (e as Error)?.message ?? "";
    if (/showing error page|chrome-error:\/\//i.test(msg))
      throw new ToolError(
        "page_load_failed",
        "The page didn't load (the address may be mistyped or the site is unreachable). Check the address and try again.",
      );
    if (/Cannot access|Cannot attach|chrome-extension:\/\//i.test(msg))
      throw new ToolError("restricted_url", msg);
    if (/No tab with given id/i.test(msg)) throw new ToolError("no_tab", msg);
    throw e;
  }
}

const INPUT_SETTLE_MS = 600;
const KEEP_BUSY_MS = 2000;

/** Tell the page agent "the next ms of input is Vixi's, not the user's" and make the pill click-through meanwhile. */
export async function trusted<T>(
  d: ToolDeps,
  tabId: number,
  ms: number,
  fn: () => Promise<T>,
): Promise<T> {
  const dialogOpen = () => d.cdp.hasLog(tabId) && !!d.cdp.log(tabId).dialog;
  await agentCall(tabId, "busy", { ms }).catch(() => undefined);
  await d.session.lock(tabId, true);
  // Input can run past its estimate (thousands of drawing points on a busy page): keep the page agent told.
  const started = Date.now();
  const keep = setInterval(() => {
    if (Date.now() - started > ms - KEEP_BUSY_MS && !dialogOpen())
      void agentCall(tabId, "busy", { ms: KEEP_BUSY_MS * 2 }).catch(() => undefined);
  }, KEEP_BUSY_MS);
  try {
    return await fn();
  } finally {
    clearInterval(keep);
    // The agent's own input is over: from here on trusted events in the page are the user's. (A page dialog blocks the
    // renderer: scripting or messaging it would hang.)
    if (!dialogOpen()) {
      // Chrome may acknowledge input before a busy page has run its handlers: the agent's own events can land late.
      await agentCall(tabId, "busy", { ms: INPUT_SETTLE_MS }).catch(() => undefined);
      await d.session.lock(tabId, false);
    }
  }
}

export async function cdpMove(cdp: CdpManager, tabId: number, x: number, y: number, buttons = 0) {
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: buttons ? "left" : "none",
    buttons,
  });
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
) {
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

/** One wheel gesture at a viewport point: dispatches `Input.dispatchMouseEvent` mouseWheel (what a trackpad / wheel sends). */
export async function cdpWheel(
  cdp: CdpManager,
  tabId: number,
  x: number,
  y: number,
  dx: number,
  dy: number,
) {
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x,
    y,
    deltaX: dx,
    deltaY: dy,
  });
}

/** `key` may hold several keys separated by spaces ("Meta+a Backspace"); `repeat` runs the whole sequence n times (max 100). */
export function keySequence(key: string): string[] {
  const k = String(key ?? "");
  return k.trim() && /\s/.test(k.trim()) ? k.trim().split(/\s+/) : [k];
}

/**
 * How to run a page script: `await` at the top level works (Chrome's REPL mode). A body with a top-level `return` is a
 * syntax error as a script, which stops it before any of it runs; the caller then runs it again with `asBody`, inside an
 * async function (V8 is the parser: no guessing at braces, strings or regexes here).
 */
export function scriptPlan(src: string, asBody = false): { expression: string; repl: boolean } {
  if (asBody) return { expression: `(async()=>{${src}\n})()`, repl: false };
  return { expression: src, repl: /\bawait\b/.test(src) };
}

/** The script failed to compile only because of a top-level `return`. */
export const isIllegalReturn = (description: string | undefined) =>
  /^SyntaxError: Illegal return statement/.test(description ?? "");

export async function cdpPress(cdp: CdpManager, tabId: number, spec: string) {
  const k = parseKey(spec);
  await cdp.send(tabId, "Input.dispatchKeyEvent", k.down);
  await cdp.send(tabId, "Input.dispatchKeyEvent", k.up);
}

export async function cdpType(cdp: CdpManager, tabId: number, text: string) {
  // Short text: real key events per character (keydown/keypress/input/keyup, like a person typing).
  // Long text: one insertText (fast; fires beforeinput/input).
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

/** A click / type target hidden under another element (agent.js resolve → `covered`); `force: true` acts anyway. */
export function assertNotCovered(covered: unknown, force: unknown): void {
  if (typeof covered === "string" && covered && force !== true) {
    throw new ToolError(
      "covered",
      `covered by ${covered}: close or scroll past it first (or, if the page re-rendered, take a new snapshot: the ref may be stale), or pass force: true to act anyway`,
    );
  }
}

/** Rejects when `signal` aborts (the user pressed Stop / Take over, the call timed out, or it was cancelled). */
export function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export type { ToolArgs, ToolContext };

// ------------------------------------------------------------------ the shared shape of a tab tool call

export interface Scope {
  t: chrome.tabs.Tab & { id: number };
  /** Aborts when the call times out, is cancelled, or the user presses Stop / Take over on this tab. */
  signal: AbortSignal;
  ctx: ToolContext;
  d: ToolDeps;
}

export interface TabToolOpts {
  /** The tab may be a restricted page (activate, close): no page scripting happens. */
  restricted?: boolean;
  /** Do not adopt the tab into Vixi's session (tab bookkeeping that is not "using" the tab). */
  noAdopt?: boolean;
  /** Skip the post-call user-activity check (calls that navigate away or close the tab). */
  noActivity?: boolean;
  /** The tool works while a page dialog (alert / confirm / prompt / beforeunload) is open. */
  dialogOk?: boolean;
  /** browser.close only: a tab Vixi itself opened may be closed even when it ended up on a blocked address. */
  closeOwn?: boolean;
}

export const dialogError = (dlg: { type: string; message: string }) =>
  new ToolError(
    "dialog_open",
    `A ${dlg.type} dialog is open on this tab: ${JSON.stringify(dlg.message.slice(0, 300))}. Call chrome_dialog (accept or dismiss) before doing anything else on this tab.`,
  );

/**
 * Wraps a tool that targets one tab: resolves the tab, ADOPTS it into Vixi's session (group + in-page indicator + brings
 * it to the front the first time), aborts the call when the user presses Stop / Take over, and adds to the result
 * what the user did in the tab meanwhile and any page dialog that is open.
 */
export function tabTool(
  d: ToolDeps,
  name: string,
  o: TabToolOpts,
  fn: (args: ToolArgs, s: Scope) => Promise<unknown>,
): (args: ToolArgs, ctx: ToolContext) => Promise<unknown> {
  return async (args, ctx) => {
    const t = (o.restricted ? await getTab(args.tab) : await pageTab(args)) as chrome.tabs.Tab & {
      id: number;
    };
    // Vixi's own origins and metadata addresses (policy.ts): no tool at all, restricted-page tools included.
    if (!(o.closeOwn && (await d.agentTabs.ids()).has(t.id))) assertAllowedTab(t);
    if (!o.dialogOk && d.cdp.hasLog(t.id) && d.cdp.log(t.id).dialog)
      throw dialogError(d.cdp.log(t.id).dialog!);
    if (!o.closeOwn) await d.agentTabs.setCurrent(t.id);
    if (!o.noAdopt) await d.session.enter(t.id, name, { focus: false }); // never in front: the user keeps their screen
    const link = d.session.link(t.id, ctx.signal);
    // A step that only looks at the page still shows what Vixi is doing (`live`: the handoff, which is not a step).
    const lookKey = LOOK_LABEL[name];
    // browser.draw: the cursor follows the pen, and a "still working" label would pull it back to the corner mid-stroke.
    const live =
      args.live === true ||
      (name === "browser.dom" && args.mode === "box") ||
      name === "browser.draw" ||
      o.noAdopt;
    const endLook = live ? undefined : lookKey ? look(d, t.id, lookKey) : stillWorking(d, t.id);
    try {
      const res = await Promise.race([
        fn(args, { t, signal: link.signal, ctx, d }),
        aborted(link.signal),
      ]);
      // Checked again at the end: a tab that moved onto a blocked address while the call ran gives nothing back.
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
      d.session.leave(t.id);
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
    return out; // the page is blocked: do not script it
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

/** Collects tabs opened while a call runs (target=_blank links, window.open, OAuth popups) and adopts them. */
export function watchNewTabs(
  d: ToolDeps,
  openerId: number,
): {
  /** Rejects without adopting anything once `signal` aborts (the user pressed Stop). */
  collect: (
    settleMs?: number,
    signal?: AbortSignal,
  ) => Promise<Array<{ tab: string; url: string; title: string }>>;
  stop: () => void;
  /** Await before acting: once a popup is selected, the user's own selected tab can no longer be looked up. */
  ready: Promise<void>;
} {
  const seen: chrome.tabs.Tab[] = [];
  // Chrome selects a tab a link opens. The user's view stays: whatever tab was selected in that window before is selected again.
  const shown = new Map<number, number>();
  let openerWindow: number | undefined;
  const ready = chrome.tabs
    .get(openerId)
    .then(async (o) => {
      openerWindow = o.windowId;
      const [sel] = await chrome.tabs.query({ active: true, windowId: o.windowId });
      if (sel?.id != null) shown.set(o.windowId, sel.id);
    })
    .catch(() => undefined);
  // A click in a BACKGROUND tab: Chrome names the window's selected tab (the user's) as the new tab's opener, not Vixi's.
  // Such a tab is ours only when Vixi's tab really opened a window (CDP Page.windowOpen), one for one; otherwise it is a
  // tab the user opened from their own tab at the same moment, and it is left alone.
  let opens = 0;
  const stopListening = d.cdp.listen((tabId, method) => {
    if (tabId !== openerId || method !== "Page.windowOpen") return;
    opens++;
    drain(); // a tab that arrived first gives the user's selection back now, not when the call ends
  });
  const pending: chrome.tabs.Tab[] = [];
  const created = new Set<number>();
  // The user selecting another tab meanwhile moves what "their view" is: never snap them back to the one before.
  const onActivated = (a: chrome.tabs.OnActivatedInfo) => {
    if (!created.has(a.tabId)) shown.set(a.windowId, a.tabId);
  };
  const adopt = (t: chrome.tabs.Tab) => {
    seen.push(t);
    // After `ready`: a tab can open before the opener's window and its selected tab are known.
    void ready.then(() => {
      const prev = shown.get(t.windowId);
      if (t.active && prev != null && prev !== t.id)
        void chrome.tabs.update(prev, { active: true }).catch(() => undefined);
    });
  };
  const viaUserTab = (t: chrome.tabs.Tab) =>
    t.openerTabId != null &&
    t.windowId === openerWindow &&
    shown.get(t.windowId) === t.openerTabId;
  // Every adopted tab used up one window open, including those Chrome credits to Vixi's tab directly.
  const credit = () => opens > seen.length;
  const on = (t: chrome.tabs.Tab) => {
    if (t.id == null) return;
    created.add(t.id);
    if (t.openerTabId === openerId) return adopt(t);
    if (viaUserTab(t) && credit()) return adopt(t);
    pending.push(t); // the windowOpen event (or the opener's window) may be known only a moment later: see drain()
  };
  const drain = () => {
    for (const t of pending.splice(0)) on(t);
  };
  chrome.tabs.onCreated.addListener(on);
  chrome.tabs.onActivated?.addListener(onActivated);
  const stop = () => {
    chrome.tabs.onCreated.removeListener(on);
    chrome.tabs.onActivated?.removeListener(onActivated);
    stopListening();
  };
  return {
    ready,
    stop,
    async collect(settleMs = 700, signal) {
      try {
        await sleep(settleMs, signal);
        await ready;
      } finally {
        stop();
      }
      drain();
      const out: Array<{ tab: string; url: string; title: string }> = [];
      for (const s of seen) {
        const t = await chrome.tabs.get(s.id!).catch(() => null);
        if (!t || t.id == null) continue;
        if (isBlockedUrl(t.url) || isBlockedUrl(t.pendingUrl)) continue; // the user's own Vixi page: not adopted, not reported
        await d.agentTabs.add(t.id);
        await d.session
          .enter(t.id, "browser.click", { opened: true, focus: false })
          .catch(() => undefined);
        out.push({ tab: String(t.id), url: redactUrl(tabUrl(t)), title: t.title ?? "" });
      }
      return out;
    },
  };
}

/**
 * A navigation (a redirect, or history) ended on one of Vixi's own origins or a metadata address: leave it (close a tab
 * Vixi just opened, otherwise go to about:blank) and fail the call. Every later tool call on such a tab is refused anyway.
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
    await d.agentTabs.remove(tabId);
    await d.session.onTabRemoved(tabId);
    d.cdp.forget(tabId);
  } else {
    await chrome.tabs.update(tabId, { url: "about:blank" }).catch(() => undefined);
  }
  throw blockedError(reason);
}
