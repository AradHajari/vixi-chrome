// The element an action is for: finding it, and waiting until it can take the action. A model cannot tell "not yet" from
// "never", and finding out costs it a whole turn, so every action waits a moment here first: for the element to appear, to stop
// moving, to be switched on, and to come out from under whatever covers it.
import { type ToolArgs, ToolError } from "../dispatcher";
import type { Scope } from "./common";
import { toTopCoords } from "./frames";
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
  /** Role and name, when they are not quite the ones asked for. */
  matched?: string;
  name?: unknown;
  secret?: unknown;
}

/** What names an element: `ref`, `selector`, or `name` with `role` and `near`; `frame`; and for a name, what it has to suit. */
export type Spec = ToolArgs & {
  /** Something to type into, a control of a form, a checkbox or radio, an option of an open list. */
  want?: "edit" | "control" | "toggle" | "option";
  /** For an option: the ref of the control whose list it is in. */
  opener?: string;
};

/** An element, with its point in the pixels of the whole tab and its ref in its own frame. */
export interface Found extends Resolved {
  frameId: number;
  /** The one of the specs that found it. */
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

async function locate(tabId: number, spec: Spec, need: Need): Promise<Found> {
  const { frameId, args } = frameOf(spec);
  const { ref, selector, name, role, near } = args;
  const how = { want: spec.want ?? need.want, opener: spec.opener, middle: need.middle };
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
    if (!isMissing(e) || ref != null || frameId) throw e;
    // Not in the page itself: it may be in one of its frames.
    const what = { selector, name, role, near, ...how, scroll: false };
    const several: number[] = [];
    const inner = (
      await agentCallAll<Resolved>(tabId, "resolve", what, (id, error) => {
        if (id && error.code === "ambiguous") several.push(id);
      })
    ).filter((f) => f.frameId);
    if (!inner.length) {
      if (several.length) await ask(several[0]!, { selector, name, role, near }, false);
      throw e;
    }
    if (inner.length > 1)
      throw new ToolError(
        "ambiguous",
        `it is in several frames of the page: pass one of the refs ${inner.map((f) => `f${f.frameId}:${f.result.ref}`).join(", ")}`,
      );
    at = inner[0]!.frameId;
    r = await ask(at, { ref: inner[0]!.result.ref });
  }
  if (!at) return { ...r, frameId: 0, by: spec };
  const p = await toTopCoords(tabId, at, r.x, r.y);
  // Nothing of the frame's own covers it; something of the page around it still may.
  const over = await agentCall<{ hit: string; tag?: string }>(tabId, "at", { ...p, ref: true });
  const covered = r.covered ?? (/^i?frame$/.test(over.tag ?? "iframe") ? null : over.hit);
  return { ...r, ...p, covered, frameId: at, by: spec };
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
  for (;;) {
    let found: Found | null = null;
    let why: ToolError | null = null;
    for (const one of specs) {
      try {
        found = await locate(s.t.id, one, need);
        why = problem(found, need);
        break;
      } catch (e) {
        if (!isMissing(e) || (e.code === "no_element" && one.ref != null)) throw e;
        why ??= e;
      }
    }
    if (found && !why) return found;
    const waited = Date.now() - started;
    const limit = need.waitMs ?? (why?.code === "covered" ? COVERED_WAIT_MS : TARGET_WAIT_MS);
    if (waited >= limit && (!limit || waited >= BUSY_WAIT_MS || !(await pageBusy(s)))) {
      if (found && willDo(found)) return found;
      throw why!;
    }
    await sleep(POLL_MS, s.signal);
  }
}
