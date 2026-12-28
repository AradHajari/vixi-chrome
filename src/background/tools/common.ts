// Helpers shared by the browser.* tools: real input, the debugger with its fallback, and what every tool in a tab goes through.
import { redactUrl } from "../../shared/redact";
import { type ToolArgs, type ToolContext, ToolError } from "../dispatcher";
import type { Area } from "../../page/overlay";
import type { Workspace } from "../workspace";
import { CdpDialogOpen, type CdpManager, CdpUnavailable } from "./cdp";
import { showStatus } from "./cursor";
import { charKey, heldKeys, parseKey } from "./keymap";
import { type AgentFn, PAGE_LOAD_FAILED_RE, agentCall, pageLoadFailed } from "./page";
import { blockReason, blockedError } from "./policy";
import { DRAW_MS, settled } from "./settle";
import { assertAllowedTab, assertScriptable, afterDrag, tabUrl } from "./tabs";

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

export function mapCdpError(e: unknown, tabId: number): never {
  if (e instanceof CdpDialogOpen) throw e;
  const msg = (e as Error)?.message ?? "";
  if (PAGE_LOAD_FAILED_RE.test(msg)) throw pageLoadFailed();
  if (/Cannot access|Cannot attach|chrome-extension:\/\//i.test(msg))
    throw new ToolError("restricted_url", msg);
  if (/No tab with given id/i.test(msg))
    throw new ToolError("no_tab", `tab ${tabId} was closed during call`);
  throw e;
}

/**
 * Chooses CDP or the scripted fallback before the first side effect, and locks the action to a single debugger session.
 * Once `commit()` has been called, a debugger disconnect or mid-action tab close reports `outcome_unknown` and stops
 * instead of replaying the mutation via script or another tab.
 */
export async function withCdpAction<T>(
  s: Pick<Scope, "d" | "t" | "signal"> & { committed?: { value: boolean } },
  action: string,
  viaCdp: (commit: () => void) => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  const { d, t, signal } = s;
  signal.throwIfAborted();
  if (!d.cdp.usable(t.id) || !(await d.cdp.ensure(t.id))) {
    signal.throwIfAborted();
    return fallback();
  }
  signal.throwIfAborted();
  const sid = d.cdp.sessionOf(t.id);
  if (sid == null) return fallback();
  const unlock = d.cdp.lockSession(t.id, sid);
  let committed = false;
  const commit = () => {
    committed = true;
    if (s.committed) s.committed.value = true;
  };
  try {
    return await viaCdp(commit);
  } catch (e) {
    const reason = signal.aborted ? signal.reason : undefined;
    if (reason instanceof ToolError && reason.code !== "no_tab") throw reason;
    if (committed) {
      if (
        e instanceof CdpUnavailable ||
        (reason instanceof ToolError && reason.code === "no_tab") ||
        /No tab with given id/i.test((e as Error)?.message ?? "")
      ) {
        throw new ToolError(
          "outcome_unknown",
          `the debugger or tab closed during ${action}; inspect the page before retrying`,
        );
      }
    }
    signal.throwIfAborted();
    if (e instanceof CdpUnavailable) return fallback();
    mapCdpError(e, t.id);
  } finally {
    unlock();
  }
}

/** Runs `p`; a page dialog that opens meanwhile (the action itself caused it) is not a failure of the action. */
export async function allowDialog<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof CdpDialogOpen) return undefined;
    throw e;
  }
}

/** Has the page agent do something to an element, without real input. */
export async function byScript<T = unknown>(
  s: Scope,
  fn: AgentFn,
  el: { ref?: string; frameId: number },
  args: ToolArgs = {},
): Promise<T> {
  s.signal.throwIfAborted();
  return agentCall<T>(s.t.id, fn, { ...args, ref: el.ref }, el.frameId);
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
 * (none: the keyboard). Sends nothing any more once the call was stopped.
 */
export async function trusted<T>(
  { d, t: { id: tabId }, signal }: Scope,
  ms: number,
  fn: () => Promise<T>,
  areas?: Area[],
): Promise<T> {
  const dialogOpen = () => d.cdp.hasLog(tabId) && !!d.cdp.log(tabId).dialog;
  signal.throwIfAborted();
  await Promise.all([
    // On a slow page it takes longer than it should: no less than until the first look below.
    agentCall(tabId, "busy", { ms: Math.max(ms, KEEP_BUSY_MS * 2) }).catch(() => undefined),
    d.workspace.lock(tabId, true, areas),
  ]);
  const started = Date.now();
  const keep = setInterval(() => {
    if (Date.now() - started > ms - KEEP_BUSY_MS && !dialogOpen())
      void agentCall(tabId, "busy", { ms: KEEP_BUSY_MS * 2 }).catch(() => undefined);
  }, KEEP_BUSY_MS);
  try {
    signal.throwIfAborted();
    return await fn();
  } finally {
    clearInterval(keep);
    if (!dialogOpen()) {
      await Promise.all([
        // After Stop or Take over what comes is the user's.
        agentCall(tabId, "busy", { ms: signal.aborted ? 0 : INPUT_SETTLE_MS }).catch(
          () => undefined,
        ),
        d.workspace.lock(tabId, false, areas),
      ]);
    }
  }
}

/** Fails a tool that only the debugger can do, saying when it can be used again. */
export function needsDebugger(cdp: CdpManager, tabId: number, tool: string): never {
  const s = Math.ceil(cdp.blockedFor(tabId) / 1000);
  const reason = s
    ? `it was just detached (Chrome's debugging bar was dismissed, or another debugger has the tab). It can be used again in ${s} s`
    : typeof chrome !== "undefined" && typeof chrome.debugger === "undefined"
      ? "this browser does not expose the debugger API"
      : "it is not available";
  throw new ToolError(
    "not_allowed",
    `${tool} needs the browser's debugger on this tab, and ${reason}`,
  );
}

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
  let mainErr: unknown;
  let failed = false;
  let result!: T;
  try {
    for (const k of keys) await cdp.send(tabId, "Input.dispatchKeyEvent", k.down);
    result = await act();
  } catch (e) {
    failed = true;
    mainErr = e;
  }
  let releaseErr: unknown;
  for (const k of keys.reverse()) {
    try {
      await cdp.send(tabId, "Input.dispatchKeyEvent", k.up);
    } catch (e) {
      if (!failed && releaseErr === undefined) releaseErr = e;
    }
  }
  if (failed) throw mainErr;
  if (releaseErr !== undefined) throw releaseErr;
  return result;
}

export async function cdpMove(
  cdp: CdpManager,
  tabId: number,
  x: number,
  y: number,
  modifiers = 0,
): Promise<void> {
  await cdp.send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
    buttons: 0,
    modifiers,
  });
}

/**
 * Presses where the pointer is. `clicks` 1-3 (double = 2); `modifiers` is a CDP bitmask (keymap.modMask) held for the whole
 * click.
 */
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

export async function cdpType(
  cdp: CdpManager,
  tabId: number,
  text: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (text.length > 64) {
    await cdp.send(tabId, "Input.insertText", { text });
    return;
  }
  for (const ch of text) {
    signal.throwIfAborted();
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
  /** The newest request the page had made when the call began: what comes after is the action's doing. */
  since: number;
  /** Shared across shallow scope copies (`browser.fill`) so an outer `no_tab` abort after commit still surfaces as `outcome_unknown`. */
  committed?: { value: boolean };
}

export interface TabToolOpts {
  /** May run on a page extensions cannot script (closing it, waiting). */
  restricted?: boolean;
  /** Does not count as using the tab: no indicator, no debugger. */
  noAttach?: boolean;
  /** Leaves out what else happened in the tab. */
  noActivity?: boolean;
  /** May run while an alert / confirm / prompt is open. */
  dialogOk?: boolean;
  /** browser.close: a tab Vixi opened may be closed even when it ended up on a blocked address. */
  closeOwn?: boolean;
  /** Shows nothing in the bar. */
  quiet?: boolean;
}

/** The tools that show the model the page. */
export const READS: ReadonlySet<string> = new Set(
  ["snapshot", "text", "screenshot", "find", "dom"].map((name) => `browser.${name}`),
);
/** The tools that may change the page: their answer says what came of it. */
export const ACTS: ReadonlySet<string> = new Set(
  ["navigate", "click", "type", "press", "select", "form_input", "fill", "hover", "drag"]
    .concat("mouse", "draw", "upload", "dialog", "evaluate")
    .map((name) => `browser.${name}`),
);

/**
 * The tools after which a spare tab is still spare (workspace.ts): its address brings back all they leave there. What
 * `evaluate` leaves depends on the script, so it says that itself.
 */
const SPARING: ReadonlySet<string> = new Set([
  ...READS,
  ...["navigate", "scroll", "hover", "wait", "console", "errors", "network", "evaluate"].map(
    (name) => `browser.${name}`,
  ),
]);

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
    let endStatus: (() => void) | undefined;
    let scope: Scope | undefined;
    let isOk = false;
    const since = d.cdp.hasLog(t.id) ? d.cdp.log(t.id).lastSeq : 0;
    try {
      if (o.noAttach) await d.workspace.assertAllowed(t.id);
      else {
        await d.workspace.enter(t.id, { session: ctx.session });
        if (!SPARING.has(name)) d.workspace.keep(t.id);
      }
      if (link.signal.aborted) throw link.signal.reason; // Stop, while the tab was being taken

      if (!o.quiet && !o.noAttach) endStatus = showStatus(d, t.id, ctx.session, name);
      const s: Scope = { t, signal: link.signal, ctx, d, since, committed: { value: false } };
      scope = s;
      const run = async () => {
        const { since: asked, actedAt = 0 } = ctx.batch ?? {};
        if (asked != null && READS.has(name))
          await settled(s, asked, Math.max(0, actedAt + DRAW_MS - Date.now()));
        return fn(args, s);
      };
      const res = await Promise.race([run(), aborted(link.signal)]);
      if (!o.closeOwn) {
        const now = await chrome.tabs.get(t.id).catch(() => null);
        if (now) assertAllowedTab(now);
      }
      isOk = true;
      if (o.noActivity) return res;
      // A batch says at its end which requests failed: a step does not wait for the answers.
      const effects = ACTS.has(name) && !ctx.batch ? requestsSince(d, t.id, since) : {};
      return await decorate(d, t.id, res, ACTS.has(name), effects);
    } catch (e) {
      if (e instanceof CdpDialogOpen) throw dialogError(e.dialog);
      if (scope?.committed?.value && e instanceof ToolError && e.code === "no_tab") {
        throw new ToolError(
          "outcome_unknown",
          `the tab closed during ${name}; inspect the page before retrying`,
        );
      }
      if (e instanceof ToolError && !o.noActivity && !link.signal.aborted) {
        const user = await activityOf(d, t.id);
        if (user?.changed)
          e.message += ` (The user used this tab since your last call: ${Object.keys(user.kinds).join(", ")}. Take a new snapshot.)`;
      }
      throw e;
    } finally {
      endStatus?.();
      link.done();
      d.workspace.leave(t.id, ctx.session, isOk);
    }
  };
}

/** What the page asked its server since request number `since`, as far as it went wrong or is not answered yet. */
export function requestsSince(d: ToolDeps, tabId: number, since: number): Record<string, unknown> {
  if (!d.cdp.hasLog(tabId)) return {};
  const log = d.cdp.log(tabId);
  const failed = log.failures(since);
  const waiting = log.waitingFor(since).slice(0, 2);
  return {
    ...(failed.length ? { failed_requests: failed } : {}),
    ...(waiting.length ? { still_loading: waiting } : {}),
  };
}

interface PageActivity {
  changed: boolean;
  count: number;
  kinds: Record<string, number>;
  last_target: string;
  age_ms: number | null;
  /** Dialogs and messages that came up since the last call. */
  appeared: string[];
}

/** null: a dialog is open, the page is between documents, or it cannot be read. */
async function activityOf(d: ToolDeps, tabId: number): Promise<PageActivity | null> {
  if (d.cdp.hasLog(tabId) && d.cdp.log(tabId).dialog) return null;
  return agentCall<PageActivity>(tabId, "activity", { reset: true }).catch(() => null);
}

/** Adds to an object result what else happened in the tab: a dialog, what the user did and, after an action, what came up. */
export async function decorate(
  d: ToolDeps,
  tabId: number,
  res: unknown,
  acted: boolean,
  effects: Record<string, unknown> = {},
): Promise<unknown> {
  if (!res || typeof res !== "object" || Array.isArray(res)) return res;
  const out = Object.assign(res as Record<string, unknown>, effects);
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
  const a = await activityOf(d, tabId);
  if (acted && a?.appeared.length) out.appeared = a.appeared;
  if (a?.changed) {
    out.user_activity = {
      events: a.count,
      kinds: a.kinds,
      last_target: a.last_target,
      seconds_ago: a.age_ms != null ? Math.round(a.age_ms / 1000) : null,
      note: "The user used this tab since your last call (typing, clicking or scrolling). Their changes are in the page now: re-read it (chrome_snapshot) before relying on earlier refs or values, and do not undo what they did.",
    };
  }
  return out;
}

/** Closes a tab and forgets it now: the result of this call must not still list it. */
export async function closeTab(d: ToolDeps, tabId: number, signal?: AbortSignal): Promise<void> {
  await afterDrag(() => chrome.tabs.remove(tabId), signal);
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
