// The element an action is for: finding it, and waiting until it can take the action. A model cannot tell "not yet" from
// "never", and finding out costs it a whole turn, so every action waits a moment here first: for the element to appear, to stop
// moving, to be switched on, and to come out from under whatever covers it.
import { type ToolArgs, ToolError } from "../dispatcher";
import type { Scope } from "./common";
import { outward } from "./frames";
import { agentCall, agentCallAll, frameOf } from "./page";
import { isUsable } from "./settle";
import { sleep } from "./tabs";

/** How long an action waits for its element, and how long while the page is still loading something. */
export const TARGET_WAIT_MS = 2000;
/** What covers it and stays, with the page waiting for nothing, is a banner and not a spinner. */
const COVERED_WAIT_MS = 1000;
export const BUSY_WAIT_MS = 5000;
const POLL_MS = 100;

/** The page agent's `resolve` answer. */
interface Resolved {
  ref: string;
  /** Where to click it. */
  x: number;
  y: number;
  width: number;
  height: number;
  tag: string;
  in_viewport: boolean;
  covered: string | null;
  /** What covers it is its own background: it is hidden behind the element it sits in. */
  behind?: boolean;
  hidden?: boolean;
  off?: "disabled" | "aria-disabled" | "no-pointer";
  moving?: boolean;
  checked?: boolean;
  control?:
    "text" | "suggest" | "select" | "list" | "checkbox" | "radio" | "value" | "sections" | "file";
  /** Its list is open. */
  open?: boolean;
  /** An option that says it is picked. "maybe": in some lists this only means the one that the arrow keys are at. */
  chosen?: "sure" | "maybe";
  /** Role and name, when they are not quite the ones asked for. */
  matched?: string;
  name?: unknown;
  secret?: unknown;
}

/**
 * What names an element: `ref`, `selector`, or `name` with `role` and `near` (all of them, if it is a list); `frame`, to look
 * nowhere else; and for a name, what it has to suit.
 */
export type Spec = ToolArgs & {
  /** Something to type into, a control of a form, a checkbox or radio, an option of an open list. */
  want?: "edit" | "control" | "toggle" | "option";
  /** For an option: the ref of the control whose list it is in. */
  opener?: string;
};

/** An element, with its point in the pixels of the whole tab and its ref in its own frame. */
export interface Found extends Resolved {
  frameId: number;
  /** The point in its own frame. */
  own: { x: number; y: number };
  /** The one of the specs that found it, with its ref: finds it again, by the ref or, once the page has drawn it anew, as before. */
  by: Spec;
}

export interface Need {
  /** `want` for a spec that does not say it. */
  want?: Spec["want"];
  /** It only has to be on the page and switched on: it is not for the mouse. */
  exists?: boolean;
  /** It may be switched off. */
  evenOff?: boolean;
  /** Its middle, if that will do at all (dragging and hovering). */
  middle?: boolean;
  /** Leave the page scrolled as it is. */
  still?: boolean;
  /** Take it as it is, once it is on the page. */
  force?: boolean;
  waitMs?: number;
}

export const hasTarget = (a: ToolArgs) => a.ref != null || !!a.selector || !!a.name;
/** The ref of an element as the model writes it. */
export const refOf = (el: { ref: string; frameId: number }) =>
  el.frameId ? `f${el.frameId}:${el.ref}` : el.ref;

const isMissing = (e: unknown): e is ToolError =>
  e instanceof ToolError && (e.code === "no_element" || e.code === "page_busy");

/** `quiet`: only whether it is there, without what to say to the model if not. */
async function locate(s: Scope, spec: Spec, need: Need, quiet: boolean): Promise<Found> {
  const tabId = s.t.id;
  const { frameId, args } = frameOf(spec);
  const { ref, selector, name, role, near } = args;
  const want = spec.want ?? need.want;
  const how = { want, opener: spec.opener, middle: need.middle, quiet };
  const found = (el: Resolved, at: number): Found => ({
    ...el,
    frameId: at,
    own: { x: r.x, y: r.y },
    by: { ...spec, want, ref: refOf({ ref: el.ref, frameId: at }) },
  });
  const ask = (at: number, what: ToolArgs, scroll = !need.still) =>
    agentCall<Resolved>(
      tabId,
      "resolve",
      { ...what, ...how, scroll, ...(at ? { prefix: `f${at}:` } : {}) },
      at,
    );
  let at = frameId;
  let r: Resolved;
  try {
    r = await ask(frameId, { ref, selector, name, role, near });
  } catch (e) {
    if (!isMissing(e) || ref != null || spec.frame != null) throw e;
    // Not in the page itself: it may be in one of its frames.
    const what = { selector, name, role, near, ...how, scroll: false, inner: true };
    const several: number[] = [];
    const one = await agentCallAll<Resolved>(tabId, "resolve", what, (id, error) => {
      if (error.code === "ambiguous") several.push(id);
    });
    if (!one.length && several.length === 1)
      await ask(several[0]!, { selector, name, role, near }, false); // throws, naming them
    if (one.length + several.length > 1)
      throw new ToolError(
        "ambiguous",
        `it is in several frames of the page: pass a ref${one.length ? ` (${one.map((f) => `f${f.frameId}:${f.result.ref}`).join(", ")})` : ""}${several.length ? `; there are more than one in ${several.map((id) => `f${id}`).join(", ")}` : ""}`,
      );
    if (!one.length) throw e;
    const { frameId, result } = one[0]!;
    at = frameId;
    r = { ...(await ask(at, { ref: result.ref })), matched: result.matched };
  }
  if (!at) return found(r, 0);
  // Nothing of the frame's own covers it; something of the pages around it still may, or it is scrolled away there.
  s.signal.throwIfAborted();
  const points = await outward(tabId, at, r, need.still);
  const { x, y } = points.at(-1)!;
  const el = found({ ...r, x, y }, at);
  for (const p of points) {
    const { hit, ref } = await agentCall<{ hit: string; ref?: string }>(
      tabId,
      "at",
      { x: p.x, y: p.y, ref: true },
      p.frameId,
    );
    if (!hit) el.in_viewport = false;
    else if (ref !== p.iframe) el.covered ??= hit;
  }
  return el;
}

/** Why the element cannot take an action now; null when it can. */
function problem(el: Found, need: Need): ToolError | null {
  if (need.force) return null;
  if (el.off === "disabled" && !need.evenOff)
    return new ToolError("disabled", "the element is disabled: something else is needed first");
  if (need.exists) return null;
  if (el.hidden || !el.in_viewport)
    return new ToolError(
      "hidden",
      "the element is on the page but not shown (a closed menu or dialog?): open that first, or pass force: true to click it by script",
    );
  if (el.off === "no-pointer")
    return new ToolError(
      "disabled",
      "the element takes no clicks (pointer-events: none), usually because it is switched off",
    );
  if (el.covered)
    return new ToolError(
      "covered",
      el.behind
        ? `hidden behind ${el.covered}, which would get the click: use what is shown in its place, or form_input to set a checkbox`
        : `covered by ${el.covered}: close or scroll past it first, or pass force: true to act anyway`,
    );
  if (el.moving) return new ToolError("hidden", "the element is still moving");
  if (el.off && !need.evenOff)
    return new ToolError("disabled", "the element is marked as disabled");
  return null;
}

/** Whether to go ahead all the same once the wait is over: it can be clicked, whatever it says. */
const willDo = (el: Found) =>
  !el.hidden && el.in_viewport && !el.covered && (!el.off || el.off === "aria-disabled");

async function pageBusy({ d, t }: Scope): Promise<boolean> {
  const tab = await chrome.tabs.get(t.id).catch(() => null);
  if (tab?.status === "loading" && !isUsable(d, t.id)) return true;
  return d.cdp.isAttached(t.id) && d.cdp.log(t.id).waitingFor().length > 0;
}

/**
 * The element that `spec` names by ref, selector or name, once it is ready. `spec` may be a list: the first that is on the
 * page counts. Throws what was in the way when the wait is over. A ref names an element that existed: if it is gone, waiting
 * does not bring it back.
 */
export async function ready(s: Scope, spec: Spec | Spec[], need: Need = {}): Promise<Found> {
  const specs = Array.isArray(spec) ? spec : [spec];
  const started = Date.now();
  let quiet = need.waitMs !== 0;
  for (;;) {
    let found: Found | null = null;
    let why: ToolError | null = null;
    for (const one of specs) {
      try {
        s.signal.throwIfAborted();
        found = await locate(s, one, need, quiet);
        why = problem(found, need);
        break;
      } catch (e) {
        const onlyRef = one.ref != null && !one.name && !one.selector;
        if (!isMissing(e) || (e.code === "no_element" && onlyRef)) throw e;
        why ??= e;
      }
    }
    if (found && !why) return found;
    const waited = Date.now() - started;
    const limit = need.waitMs ?? (why?.code === "covered" ? COVERED_WAIT_MS : TARGET_WAIT_MS);
    if (waited >= limit && (!limit || waited >= BUSY_WAIT_MS || !(await pageBusy(s)))) {
      if (found && willDo(found)) return found;
      if (found || !quiet) throw why!;
      quiet = false; // once more, for what to tell the model
      continue;
    }
    await sleep(POLL_MS, s.signal);
  }
}
