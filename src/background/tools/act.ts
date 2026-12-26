// Acting on the page: click, type, press, select, hover, form_input and fill. Each waits until its element is ready
// (target.ts), sends the cursor there (cursor.ts), gives the page real input through the debugger (common.ts), waits for what
// that sets off (settle.ts), and answers with what became of it: a click that changed nothing must not read as a success.
import { type ToolArgs, ToolError, type ToolFn } from "../dispatcher";
import type { PopupWatcher } from "../workspace";
import {
  type Scope,
  type ToolDeps,
  allowDialog,
  byScript,
  cdpClick,
  cdpMove,
  cdpPress,
  cdpType,
  keySequence,
  num,
  str,
  strokeArea,
  tabTool,
  trusted,
  withCdpAction,
  withKeysHeld,
} from "./common";
import { type CursorKind, type Target, aim } from "./cursor";
import { focusedFrame } from "./frames";
import { modMask, parseKey } from "./keymap";
import { agentCall, frameOf } from "./page";
import { REACT_MS, settled } from "./settle";
import { sleep, tabUrl } from "./tabs";
import { type Found, type Need, type Spec, hasTarget, ready, refOf } from "./target";

/** Between batch steps only a moment: the next step waits for its own target. */
const STEP_MS = 50;
/** How long after a click or key press a tab it opens appears. */
const POPUP_MS = 300;
/** How long the options of a list take to appear once it is open (longer while the page is loading them). */
const OPTIONS_MS = 1500;
/** Most are there by now: the time to look further down a long list. */
const LIST_OPENS_MS = 400;
/** How many times a long list is scrolled on to find an option, and how long it takes to draw the next rows. */
const LIST_TURNS = 40;
const LIST_DRAW_MS = 60;
/** How long a checkbox or list gets to show what it was set to. */
const MARK_MS = 500;
const NEW_TAB_NOTE =
  "The click opened a new tab; it is now in the Vixi group. Use that tab id to continue there.";

/** Only the keys that press a link or button can open a tab; for the others (Tab, arrows, Meta+c) there is nothing to wait for. */
export function keyMayOpenPopup(spec: string): boolean {
  const { key } = parseKey(spec).down;
  return key === "Enter" || key === " ";
}

/** Where the tab is, once the page is done with an action. */
export async function afterAction(s: Scope): Promise<Record<string, unknown>> {
  if (s.d.cdp.hasLog(s.t.id) && s.d.cdp.log(s.t.id).dialog) return {}; // a dialog blocks the page: do not wait for it
  const t = s.ctx.batch?.more
    ? await settled(s, null, STEP_MS)
    : await settled(s, s.ctx.batch?.since ?? s.since, REACT_MS);
  if (s.ctx.batch && !s.ctx.batch.more) s.ctx.batch.settled = true;
  return { url: t ? tabUrl(t) : "", title: t?.title ?? "" };
}

/**
 * The tabs an action opened, watched for until the page has settled and for at least POPUP_MS. Between batch steps this does
 * not wait unless one has already appeared, but the watcher runs its full time either way: a late popup still gives the
 * user their tab back.
 */
async function openedTabs(watch: PopupWatcher, s: Scope, done?: Promise<unknown>) {
  const all = Promise.all([sleep(POPUP_MS, s.signal), done?.catch(() => undefined)])
    .then(() => watch.collect(0, s.signal))
    .finally(watch.stop);
  if (s.ctx.batch?.more) {
    all.catch(() => undefined);
    await sleep(STEP_MS, s.signal);
    if (!watch.caught()) return [];
  }
  return all;
}

/** Runs an action that may open a tab. */
async function watched<T>(s: Scope, act: () => Promise<T>) {
  const watch = s.d.workspace.watchPopups(s.t.id);
  await watch.ready;
  let res: T | undefined;
  try {
    res = await allowDialog(act());
  } catch (e) {
    await watch.collect(POPUP_MS, s.signal).catch(() => []);
    throw e;
  }
  const done = afterAction(s);
  const [tabs, after] = await Promise.all([openedTabs(watch, s, done), done]);
  return { res, tabs, after };
}

/** The element, ready, with the cursor on it. */
export async function reach(
  s: Scope,
  kind: CursorKind,
  args: ToolArgs,
  spec: Spec | Spec[],
  need: Need = {},
): Promise<Found> {
  let el = await ready(s, spec, need);
  // The page may move while the cursor is on its way: then after it.
  for (let tries = 0; (await aim(s, kind, args, el)) && tries < 3; tries++) {
    const now = await ready(s, spec, need);
    const moved = Math.abs(now.x - el.x) >= 2 || Math.abs(now.y - el.y) >= 2;
    el = now;
    if (!moved) break;
  }
  return el;
}

/** The point {x, y} of a call that names no element. */
export function pointIn(args: ToolArgs, orElse = "x and y"): { x: number; y: number } {
  const x = num(args.x);
  const y = num(args.y);
  if (x == null || y == null)
    throw new ToolError("invalid", `pass name, ref, selector, or ${orElse}`);
  return { x, y };
}

/** How often a moving element is followed before it is clicked where it is. */
const FOLLOWS = 10;

interface Clicking {
  button: string;
  double: boolean;
  clicks: number;
  modifiers: unknown;
  /** Also on what covers it. */
  force?: boolean;
}
const PLAIN_CLICK: Clicking = { button: "left", double: false, clicks: 1, modifiers: undefined };

/** A real click at a point; by script when there is no debugger. */
function clickAt(s: Scope, at: { x: number; y: number }, el: Found | null, how: Clicking) {
  const id = s.t.id;
  const mask = modMask(how.modifiers);
  return trusted(
    s,
    2500,
    () =>
      withCdpAction(
        s,
        "click",
        (commit) => {
          commit();
          return withKeysHeld(s.d.cdp, id, mask, async () => {
            const { x, y } = await pointAt(s, at, how.force ? null : el, mask);
            s.signal.throwIfAborted();
            await cdpClick(s.d.cdp, id, x, y, how.button, how.double, how.clicks, mask);
            if (el && !how.force) await assertLanded(s, el);
          });
        },
        () => clickByScript(s, at, el, how),
      ),
    [strokeArea([at])],
  );
}

/**
 * Moves the pointer to the element, and after it when it is not there any more: a page may still be scrolling to what has
 * just opened, and it moves between looking and pressing.
 */
async function pointAt(s: Scope, at: { x: number; y: number }, el: Found | null, mask: number) {
  await cdpMove(s.d.cdp, s.t.id, at.x, at.y, mask);
  for (let i = 0, now = el; now; i++) {
    const is = await byScript<{ x: number; y: number }>(s, "aim", now).catch((e) => {
      if (isMissing(e)) return null; // drawn anew
      throw e;
    });
    if (i === FOLLOWS || (is && Math.hypot(is.x - now.own.x, is.y - now.own.y) < 2)) break;
    await sleep(STEP_MS, s.signal);
    at = now = await ready(s, now.by, { force: true });
    await cdpMove(s.d.cdp, s.t.id, at.x, at.y, mask);
  }
  return at;
}

/** Fails when the button went down on something else than the element. */
async function assertLanded(s: Scope, el: Found): Promise<void> {
  const { on } = await byScript<{ on?: string }>(s, "landed", el).catch(() => ({ on: "" }));
  if (on)
    throw new ToolError(
      "missed",
      `the page moved, and the click landed on ${on} instead: look at the page before you go on`,
    );
}

const clickByScript = (
  s: Scope,
  { x, y }: { x: number; y: number },
  el: Found | null,
  how: Clicking,
): Promise<void> =>
  byScript(s, "click", el ?? { frameId: 0 }, el ? { ...how } : { ...how, x, y }).then(
    () => undefined,
  );

interface State {
  checked?: boolean;
  /** What it holds; not said of a secret. */
  value?: string;
  /** What it held before something was typed into it. */
  before?: string;
  /** An editor (contenteditable), not an input. */
  editable?: boolean;
}

/** What an element holds now; {} when that is not known. A page may have drawn it anew: then it is looked for by its name. */
async function stateOf(s: Scope, el: { ref?: string; frameId: number; by?: Spec }): Promise<State> {
  const of = (it: { ref?: string; frameId: number }) =>
    agentCall<State>(s.t.id, "state", { ref: it.ref }, it.frameId);
  try {
    return await of(el);
  } catch {
    if (!el.by) return {};
    return again(s, el.by)
      .then(of)
      .catch(() => ({}));
  }
}
const again = (s: Scope, by: Spec) => ready(s, by, { exists: true, still: true, waitMs: 0 });

/** A checkbox's mark, once it is what it should be: some pages ask their server first. */
async function markOf(s: Scope, el: Found, should: boolean): Promise<boolean | undefined> {
  for (const until = Date.now() + MARK_MS; ; await sleep(STEP_MS, s.signal)) {
    const { checked } = await stateOf(s, el);
    if (checked === undefined || checked === should || Date.now() > until) return checked;
  }
}

/** What typing left in a field, when that is not the text: a mask, a length limit, a field that refused it. */
function notAsTyped(is: State, text: string, clear: boolean): string | undefined {
  if (is.value === undefined) return undefined;
  const flat = (v = "") => v.replace(/[\s\u200b\ufeff]+/g, ""); // editors keep the caret in place with the last two
  const [holds, had, typed] = [is.value, is.before, text].map(flat) as [string, string, string];
  const added = typed
    ? holds.includes(typed) && holds.length === had.length + typed.length
    : !text || is.value !== is.before;
  return (clear ? holds === typed : added) ? undefined : is.value.slice(0, 200);
}

/** Gives an element the focus and types into it; without one, into what has the focus. Answers what it holds before Enter. */
async function typeInto(
  s: Scope,
  el: Found | null,
  o: { text: string; clear: boolean; submit: boolean; frameId?: number },
): Promise<State> {
  const { cdp } = s.d;
  const id = s.t.id;
  const { text, clear, submit } = o;
  const at: { ref?: string; frameId: number; by?: Spec } = {
    ref: el?.ref,
    frameId: el?.frameId ?? o.frameId ?? 0,
    by: el?.by,
  };
  const typed = trusted(
    s,
    4600,
    () =>
      withCdpAction(
        s,
        "type",
        async (commit) => {
          const focus = () =>
            byScript<State & { tag: string; ref: string; selected?: boolean }>(s, "focus", at, {
              clear,
            });
          let f = await focus();
          if (!f.editable && !at.frameId && /^i?frame$/.test(f.tag)) {
            const inner = await focusedFrame(id);
            if (inner) {
              at.frameId = inner;
              f = await focus();
            }
          }
          if (!f.editable)
            throw new ToolError("invalid", `the element (${f.tag}) does not accept text`);
          at.ref = f.ref;
          s.signal.throwIfAborted();
          if (f.selected || text || submit) commit();
          if (f.selected) await cdpPress(cdp, id, "Backspace");
          if (text) await cdpType(cdp, id, text, s.signal);
          const is = await stateOf(s, at);
          s.signal.throwIfAborted();
          if (submit) await cdpPress(cdp, id, "Enter");
          return { ...is, before: f.before };
        },
        () => byScript<State>(s, "type", at, { text, clear, submit }),
      ),
    [],
  );
  return (await allowDialog(typed)) ?? {};
}

/** Sets a checkbox, switch or radio: with a click, and by script when it is hidden or a click does not do it. */
async function mark(s: Scope, el: Found, on: boolean): Promise<void> {
  if (el.hidden || el.behind) await aim(s, "click", {}, el);
  else {
    const at = await reach(s, "click", {}, el.by);
    if (at.checked === on) return;
    await clickAt(s, at, at, PLAIN_CLICK);
    if ((await markOf(s, at, on)) === on) return;
  }
  const now = await again(s, el.by);
  await byScript(s, "form_input", now, { value: on });
  if ((await markOf(s, now, on)) !== on)
    throw new ToolError("invalid", `it stays ${on ? "unchecked" : "checked"}`);
}

/** The page agent's `form_input` answer. */
interface Input {
  set: boolean;
  note?: string;
  value?: string | string[];
  label?: string[];
}

/** Picks in a <select>. `picked`: the option, if it is not called quite what was asked for. */
async function pickNative(
  s: Scope,
  el: Found,
  value: unknown,
): Promise<Input & { picked?: string }> {
  const r = await byScript<Input>(s, "form_input", el, { value });
  const label = (r.label ?? []).join(", ");
  // Some pages ask their server first, and show the old one meanwhile.
  for (const until = Date.now() + MARK_MS; !r.set; await sleep(STEP_MS, s.signal)) {
    const { value: holds } = await stateOf(s, el);
    r.set = holds === undefined || holds === label;
    if (!r.set && Date.now() > until)
      throw new ToolError("invalid", `the page put it back to ${JSON.stringify(holds)}`);
  }
  const same = (a: unknown) => str(a).trim().toLowerCase() === str(value).trim().toLowerCase();
  return Array.isArray(value) || same(r.value) || same(label) ? r : { ...r, picked: label };
}

const isMissing = (e: unknown): e is ToolError => e instanceof ToolError && e.code === "no_element";

/**
 * Picks an option of the list that belongs to `list`. Answers its name if that is not quite the one asked for. `several`: the
 * list takes more than one, and a click on one that is picked takes it out.
 */
async function choose(
  s: Scope,
  list: Found,
  value: string,
  { waitMs = OPTIONS_MS, several = false } = {},
): Promise<string | undefined> {
  const option: Spec = { name: value, frame: `f${list.frameId}`, opener: list.ref };
  const pick = async (waitMs: number) => {
    const el = await reach(s, "select", {}, option, { want: "option", waitMs });
    if (!several || el.chosen !== "sure") await clickAt(s, el, el, PLAIN_CLICK);
    await sleep(STEP_MS, s.signal);
    if (several && el.chosen === "maybe") {
      const now = await again(s, el.by).catch(() => el);
      if (!now.chosen && !now.hidden) await clickAt(s, now, now, PLAIN_CLICK); // it was, and is not any more
    }
    return el.matched;
  };
  const turn = async (start: boolean) => {
    const { moved } = await byScript<{ moved: boolean }>(s, "turn_list", list, { start }).catch(
      () => ({ moved: false }),
    );
    if (moved) await sleep(LIST_DRAW_MS, s.signal);
    return moved;
  };
  const orMissing = (p: Promise<string | undefined>) =>
    p.then(
      (matched) => ({ matched }),
      (e: unknown) => {
        if (isMissing(e)) return null;
        throw e;
      },
    );
  let done = await orMissing(pick(LIST_OPENS_MS));
  // A long list draws only the rows that can be seen, and opens at the one that is picked.
  if (!done && ((await turn(true)) || (await turn(false)))) {
    for (let i = 0; !done && i < LIST_TURNS; i++) {
      done = await orMissing(pick(0));
      if (!done && !(await turn(false))) break;
    }
    if (!done) await turn(true);
  }
  return done ? done.matched : pick(waitMs - LIST_OPENS_MS);
}

/** Opens a list and picks an option; one that is not in it is typed, if the list takes that, for lists that search. */
async function openAndChoose(
  s: Scope,
  list: Found,
  value: string,
  several = false,
): Promise<string | undefined> {
  if (!list.open && !(await listOpen(s, list))) {
    await byScript(s, "will_open", list);
    await clickAt(s, list, list, PLAIN_CLICK);
  }
  const typable = list.control === "suggest";
  const has = (e: unknown) => isMissing(e) && e.message.includes("The list has");
  try {
    const waitMs = typable ? LIST_OPENS_MS : OPTIONS_MS;
    return await choose(s, list, value, { waitMs, several }).catch(async (e) => {
      if (!typable || !isMissing(e)) throw e;
      await typeInto(s, list, { text: value, clear: true, submit: false });
      return choose(s, list, value, { several }).catch((e2) => {
        if (
          e2 instanceof ToolError &&
          (e2.code === "outcome_unknown" ||
            e2.code === "user_stopped" ||
            e2.code === "user_took_over")
        )
          throw e2;
        throw has(e) && !has(e2) ? e : e2; // what the list had, rather than that it is empty now
      });
    });
  } catch (e) {
    if (!(e instanceof ToolError && e.code === "outcome_unknown")) await closeList(s, list);
    throw e;
  }
}

const listOpen = (s: Scope, list: Found) =>
  byScript<{ open: boolean }>(s, "list_open", list).then(
    (r) => r.open,
    () => false,
  );

/** Closes a list that stayed open. Only then: Escape would close the dialog that the field is in. */
async function closeList(s: Scope, list: Found): Promise<void> {
  if (await listOpen(s, list))
    await trusted(
      s,
      1000,
      () =>
        withCdpAction(
          s,
          "close list",
          (commit) => {
            commit();
            return cdpPress(s.d.cdp, s.t.id, "Escape");
          },
          () =>
            byScript(s, "press", { frameId: 0 }, { key: "Escape", repeat: 1 }).then(
              () => undefined,
            ),
        ),
      [],
    ).catch((e) => {
      if (
        e instanceof ToolError &&
        (e.code === "outcome_unknown" || e.code === "user_stopped" || e.code === "user_took_over")
      )
        throw e;
      return undefined;
    });
}

/** The list with the cursor on it. One that is open may lie behind its options. */
const reachList = async (s: Scope, el: Found, args: ToolArgs = {}) =>
  el.open ? el : reach(s, "select", args, el.by);

/** Picks several options. Some lists stay open for the next one, others close after each. */
async function chooseAll(s: Scope, list: Found, values: string[]): Promise<void> {
  for (const name of values) {
    const pick = async () => openAndChoose(s, await again(s, list.by), name, true);
    const holds = async () =>
      (await byScript<{ holds: boolean }>(s, "holds", await again(s, list.by), { name })).holds;
    const had = await holds();
    try {
      await pick();
    } catch (e) {
      if (!had || !isMissing(e)) throw e; // some lists leave out what is picked
    }
    if (had && !(await holds())) await pick(); // the click took it out
  }
  await closeList(s, await again(s, list.by));
}

/** Types a date or time into a field made of parts (month, day, year), each into its own. A date may be given as 2030-05-06. */
async function fillSections(s: Scope, el: Found, value: string): Promise<string | undefined> {
  const { sections } = await byScript<{
    sections: Array<{ ref: string; name: string; max: number }>;
  }>(s, "sections", el);
  let parts = value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value);
  const kinds = sections.map(({ max }) => (max > 31 ? 1 : max === 12 ? 2 : 3)); // year, month, day
  if (iso && [...kinds].sort().join() === "1,2,3") parts = kinds.map((k) => iso[k]!);
  if (parts.length !== sections.length)
    throw new ToolError(
      "invalid",
      `it has the parts ${sections.map((p) => p.name).join(", ")}: pass a value for each, in this order`,
    );
  const id = s.t.id;
  for (const [i, { ref }] of sections.entries()) {
    // Clicked as a user does: such a field keeps track of the part by itself, and setting the focus or the caret confuses it.
    const part = await ready(s, { ref: refOf({ ref, frameId: el.frameId }) });
    await clickAt(s, part, part, PLAIN_CLICK);
    const text = parts[i]!;
    await trusted(
      s,
      1000,
      () =>
        withCdpAction(
          s,
          "type",
          (commit) => {
            commit();
            return cdpType(s.d.cdp, id, text, s.signal);
          },
          async () => void (await byScript(s, "type", part, { text })),
        ),
      [],
    );
  }
  const { value: holds = "" } = await stateOf(s, el);
  const now = holds.split(" ");
  const same = (a: string, b = "") =>
    a.toLowerCase() === b.toLowerCase() || (/^\d+$/.test(a) && Number(a) === Number(b)); // "PM" and "pm", "05" and "5"
  return now.length === parts.length && now.every((part, i) => same(part, parts[i]))
    ? undefined
    : `holds ${JSON.stringify(holds)}`;
}

const ON = /^(true|yes|on|checked|1)$/i;
const OFF = /^(false|no|off|unchecked|0|)$/i;

/** Fills in one field of a form, the way its kind takes it. Answers what is worth knowing about it. `more`: others follow. */
async function fillIn(
  s: Scope,
  field: Spec,
  value: string | string[],
  more: boolean,
): Promise<string | undefined> {
  const text = str(value);
  // The label may be that of a group: "Size" over the radio buttons Small and Large.
  const choice = (name: string): Spec => ({
    name,
    near: [field.near, field.name].filter(Boolean),
    want: "toggle",
  });
  const first = Array.isArray(value) ? value[0] : value;
  const el = await ready(s, field.name && first ? [field, choice(first)] : field, {
    want: "control",
    exists: true,
  });
  const ofGroup = el.by.want === "toggle";
  if (Array.isArray(value) && ofGroup) {
    for (const v of value) await mark(s, await ready(s, choice(v), { exists: true }), true);
    return undefined;
  }
  if (Array.isArray(value) && el.control !== "select") {
    if (el.control !== "list" && el.control !== "suggest")
      throw new ToolError("invalid", "it does not take several values");
    await chooseAll(s, await reachList(s, el), value);
    return undefined;
  }
  switch (el.control) {
    case "file":
      throw new ToolError("invalid", "it takes a file: use chrome_act kind=upload");
    case "checkbox":
    case "radio":
      if (!ofGroup && !ON.test(text) && !OFF.test(text))
        throw new ToolError("invalid", "it is a checkbox: pass true or false");
      await mark(s, el, ofGroup || ON.test(text));
      return undefined;
    case "select": {
      await aim(s, "select", {}, el);
      const { picked } = await pickNative(s, el, value);
      return picked && `picked ${JSON.stringify(picked)}`;
    }
    case "value": {
      await aim(s, "select", {}, el);
      const { set, note } = await byScript<Input>(s, "form_input", el, { value });
      if (!set) throw new ToolError("invalid", note ?? "the page did not take the value");
      return note;
    }
    case "sections":
      return fillSections(s, await reach(s, "type", {}, el.by), text);
    case "list": {
      const picked = await openAndChoose(s, await reachList(s, el), text);
      return picked && `picked ${picked}`;
    }
    default: {
      const at = await reach(s, "type", {}, el.by);
      if (at.control === "suggest") await byScript(s, "will_open", at);
      const is = await typeInto(s, at, { text, clear: true, submit: false });
      if (at.control !== "suggest" || !text) {
        const holds = notAsTyped(is, text, true);
        return holds === undefined ? undefined : `holds ${JSON.stringify(holds)}`;
      }
      return choose(s, at, text).then(
        (picked) => picked && `picked ${picked}`,
        async (e: unknown) => {
          if (!isMissing(e)) throw e;
          // What it suggests instead is there to look at, unless it would lie over the next field.
          if (more) await byScript(s, "blur", at);
          return "typed, but no suggestion with these words came up";
        },
      );
    }
  }
}

export function actTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp } = d;
  return {
    "browser.click": tabTool(d, "browser.click", {}, async (args, s) => {
      const how: Clicking = {
        button: str(args.button) || "left",
        double: args.double === true,
        clicks: Math.min(3, Math.max(0, Math.floor(num(args.clicks) ?? 0))), // 1 / 2 / 3 (triple); `double` is 2
        modifiers: args.modifiers,
        force: args.force === true,
      };
      modMask(args.modifiers); // validated first: a bad name must not click
      const at = hasTarget(args) ? null : pointIn(args);
      const el = at ? null : await reach(s, "click", args, args, { force: how.force });
      let hit = "";
      if (at) {
        await aim(s, "click", args, at);
        hit = await agentCall<{ hit: string }>(s.t.id, "at", at).then(
          (r) => r.hit,
          () => "",
        );
      }
      const unseen = !!el && (el.hidden || !el.in_viewport);
      const { tabs, after } = await watched(s, () =>
        unseen ? clickByScript(s, el, el, how) : clickAt(s, el ?? at!, el, how),
      );
      let note = "";
      if (unseen) note = "the element is not on the screen: clicked by script, not by mouse";
      else if (el?.off) note = "the element is marked as disabled: the click may have done nothing";
      let checked: boolean | undefined;
      if (el?.checked !== undefined && !how.double && how.clicks < 2) {
        const should = el.control === "radio" || !el.checked;
        checked = await markOf(s, el, should);
        if (checked === !should) note = "the click did not change it";
      }
      return {
        clicked: true,
        ...(hit ? { hit } : {}),
        ...(el?.matched ? { matched: el.matched } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(note ? { note } : {}),
        ...after,
        ...(tabs.length ? { new_tabs: tabs, note: NEW_TAB_NOTE } : {}),
      };
    }),

    "browser.type": tabTool(d, "browser.type", {}, async (args, s) => {
      if (args.text == null) throw new ToolError("invalid", "text is required");
      const o = {
        text: str(args.text),
        clear: args.clear !== false,
        submit: args.submit === true,
        frameId: frameOf(args).frameId,
      };
      let el: Found | null = null;
      if (hasTarget(args)) {
        el = await reach(s, "type", args, args, { want: "edit", force: args.force === true });
      } else {
        await aim(s, "type", args, await focusPoint(s));
      }
      const is = await typeInto(s, el, o);
      const holds = notAsTyped(is, o.text, o.clear);
      const note =
        is.editable && !holds
          ? "the field itself stays empty: its editor shows the text elsewhere, or refused it"
          : "the field does not hold exactly what was typed";
      return {
        typed: true,
        ...(el?.matched ? { matched: el.matched } : {}),
        ...(holds !== undefined ? { value: holds, note } : {}),
        ...(o.submit ? await afterAction(s) : {}),
      };
    }),

    "browser.press": tabTool(d, "browser.press", {}, async (args, s) => {
      const id = s.t.id;
      const key = str(args.key);
      const keys = keySequence(key);
      keys.forEach((k) => parseKey(k)); // validate every key before pressing any
      const repeat = Math.max(1, Math.min(100, Math.floor(num(args.repeat) ?? 1)));
      await aim(s, "press", args, await focusPoint(s));
      const press = () =>
        trusted(
          s,
          2500,
          () =>
            withCdpAction(
              s,
              "press",
              async (commit) => {
                commit();
                for (let i = 0; i < repeat * keys.length; i++) {
                  s.signal.throwIfAborted();
                  await cdpPress(cdp, id, keys[i % keys.length]!);
                }
              },
              () => byScript(s, "press", { frameId: 0 }, { key, repeat }).then(() => undefined),
            ),
          [],
        );
      const pressed = { pressed: true, ...(repeat > 1 ? { repeat } : {}) };
      if (!keys.some(keyMayOpenPopup)) {
        await allowDialog(press());
        return pressed;
      }
      const { tabs, after } = await watched(s, press);
      return { ...pressed, ...after, ...(tabs.length ? { new_tabs: tabs } : {}) };
    }),

    "browser.select": tabTool(d, "browser.select", {}, async (args, s) => {
      if (args.value == null && args.label == null)
        throw new ToolError("invalid", "pass value or label");
      const el = await ready(s, args, { want: "control", exists: true });
      if (el.control === "list" || el.control === "suggest") {
        const list = await reachList(s, el, args);
        if (Array.isArray(args.value)) {
          await chooseAll(s, list, args.value.map(str));
          return { selected: args.value.length, ...(await afterAction(s)) };
        }
        const label = str(args.label ?? args.value);
        const picked = await openAndChoose(s, list, label);
        return {
          selected: label,
          ...(picked ? { matched: picked } : {}),
          ...(await afterAction(s)),
        };
      }
      if (el.control !== "select")
        throw new ToolError("invalid", "it is not a list: click it, or set it with form_input");
      await aim(s, "select", args, el);
      const { value, picked = el.matched } = await pickNative(s, el, args.value ?? args.label);
      return { selected: value, ...(picked ? { matched: picked } : {}) };
    }),

    "browser.form_input": tabTool(d, "browser.form_input", {}, async (args, s) => {
      if (args.value === undefined)
        throw new ToolError(
          "invalid",
          "value is required (text, number, true / false, or a list for a multi-select)",
        );
      if (!hasTarget(args)) throw new ToolError("invalid", "pass name, ref or selector");
      const el = await ready(s, args, { want: "control", exists: true });
      const text = typeof args.value === "string" || typeof args.value === "number";
      await aim(s, text ? "type" : "click", args, el);
      return el.control === "select"
        ? pickNative(s, el, args.value)
        : byScript(s, "form_input", el, { value: args.value });
    }),

    "browser.fill": tabTool(d, "browser.fill", {}, async (args, s) => {
      const fields = Array.isArray(args.fields) ? (args.fields as ToolArgs[]) : [];
      if (!fields.length) throw new ToolError("invalid", "fields is required: [{name, value}, …]");
      // The cursor goes from field to field as quickly as in a batch.
      const steps: Scope = { ...s, ctx: { ...s.ctx, batch: s.ctx.batch ?? { more: true } } };
      const filled: string[] = [];
      const notes: Record<string, string> = {};
      const failed: string[] = [];
      for (const [i, { value, ...field }] of fields.entries()) {
        const name = str(field.name ?? field.ref ?? field.selector);
        try {
          if (!hasTarget(field)) throw new ToolError("invalid", "pass name, ref or selector");
          if (value == null) throw new ToolError("invalid", "pass value or values");
          const note = await fillIn(
            steps,
            field,
            Array.isArray(value) ? value.map(str) : str(value),
            i < fields.length - 1,
          );
          filled.push(name);
          if (note) notes[name] = note;
        } catch (e) {
          if (e instanceof ToolError && e.code === "outcome_unknown") {
            throw new ToolError(
              "outcome_unknown",
              `${e.message} while filling ${JSON.stringify(name)}${filled.length ? `. Already filled: ${filled.join(", ")}` : ""}`,
            );
          }
          if (!(e instanceof ToolError) || s.signal.aborted) throw e;
          failed.push(`${JSON.stringify(name)}: ${e.message}`);
        }
      }
      if (failed.length)
        throw new ToolError(
          "invalid",
          `not filled: ${failed.join("; ")}${filled.length ? `. Filled: ${filled.join(", ")}.` : ""}`,
        );
      return {
        filled: filled.length,
        ...(Object.keys(notes).length ? { notes } : {}),
        ...(await afterAction(s)),
      };
    }),

    "browser.hover": tabTool(d, "browser.hover", {}, async (args, s) => {
      const id = s.t.id;
      const ms = Math.max(0, Math.min(num(args.duration_ms) ?? 450, 5000));
      let el: Found | null = null;
      if (hasTarget(args))
        el = await reach(s, "hover", args, args, { middle: true, evenOff: true });
      const p = el ?? pointIn(args);
      if (!el) await aim(s, "hover", args, p);
      const move = (x: number, y: number) =>
        cdp.send(id, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y,
          button: "none",
          buttons: 0,
        });
      return trusted(
        s,
        2500 + ms,
        () =>
          withCdpAction(
            s,
            "hover",
            async (commit) => {
              commit();
              // A real pointer: near, then onto the point (mouseenter, mouseover, :hover and tooltips all need real moves).
              await move(Math.max(0, p.x - 6), Math.max(0, p.y - 4));
              await move(p.x, p.y);
              if (ms) await sleep(ms, s.signal);
              const info = el
                ? await agentCall(id, "hover_info", { ref: el.ref }, el.frameId)
                : await agentCall(id, "hover", { x: p.x, y: p.y, synthetic: false });
              return { hovered: true, ...info, x: p.x, y: p.y, trusted: true };
            },
            async () => {
              const info = el
                ? await agentCall(id, "hover", { ref: el.ref }, el.frameId)
                : await agentCall(id, "hover", { x: p.x, y: p.y });
              if (ms) await sleep(ms, s.signal);
              return { hovered: true, ...info, trusted: false };
            },
          ),
        [strokeArea([p])],
      );
    }),
  };
}

/** Where the keyboard's input goes, for the cursor. */
async function focusPoint(s: Scope): Promise<Target | null> {
  const f = await agentCall<Target & { at: { x: number; y: number } | null }>(
    s.t.id,
    "focused",
  ).catch(() => null);
  return f && { ...f.at, name: f.name, secret: f.secret };
}
