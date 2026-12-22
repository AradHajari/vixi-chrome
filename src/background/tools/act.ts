// Acting on the page: click, type, press, select, hover, form_input and fill. Each waits until its element is ready
// (target.ts), sends the cursor there (cursor.ts), gives the page real input through the debugger (common.ts), waits for what
// that sets off (settle.ts), and answers with what became of it: a click that changed nothing must not read as a success.
import { type ToolArgs, ToolError, type ToolFn } from "../dispatcher";
import type { PopupWatcher } from "../workspace";
import {
  type Scope,
  type ToolDeps,
  allowDialog,
  cdpClick,
  cdpPress,
  cdpType,
  keySequence,
  num,
  str,
  strokeArea,
  tabTool,
  trusted,
  withCdp,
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
/** How long a checkbox gets to change after a click on it. */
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
  for (let tries = 0; ; tries++) {
    const el = await ready(s, spec, need);
    if (!(await aim(s, kind, args, el))) return el;
    // The page may have moved while the cursor was on its way.
    const now = await ready(s, spec, need);
    if (tries > 1 || (Math.abs(now.x - el.x) < 2 && Math.abs(now.y - el.y) < 2)) return now;
  }
}

/** The point {x, y} of a call that names no element. */
export function pointIn(args: ToolArgs, orElse = "x and y"): { x: number; y: number } {
  const x = num(args.x);
  const y = num(args.y);
  if (x == null || y == null)
    throw new ToolError("invalid", `pass name, ref, selector, or ${orElse}`);
  return { x, y };
}

interface Clicking {
  button: string;
  double: boolean;
  clicks: number;
  modifiers: unknown;
}
const PLAIN_CLICK: Clicking = { button: "left", double: false, clicks: 1, modifiers: undefined };

/** A real click at a point; by script when there is no debugger. */
function clickAt(s: Scope, at: { x: number; y: number }, el: Found | null, how: Clicking) {
  const id = s.t.id;
  const mask = modMask(how.modifiers);
  return trusted(
    s.d,
    id,
    2500,
    () =>
      withCdp(
        s.d.cdp,
        id,
        () =>
          withKeysHeld(s.d.cdp, id, mask, () =>
            cdpClick(s.d.cdp, id, at.x, at.y, how.button, how.double, how.clicks, mask),
          ),
        () => clickByScript(s, at, el, how),
      ),
    [strokeArea([at])],
  );
}

const clickByScript = (
  s: Scope,
  at: { x: number; y: number },
  el: Found | null,
  how: Clicking,
): Promise<void> =>
  agentCall(s.t.id, "click", { ...how, ...(el ? { ref: el.ref } : at) }, el?.frameId).then(
    () => undefined,
  );

interface State {
  checked?: boolean;
  value?: string;
  editable?: boolean;
}
const stateOf = (s: Scope, el: { ref?: string; frameId: number }): Promise<State> =>
  agentCall<State>(s.t.id, "state", { ref: el.ref }, el.frameId).catch(() => ({}));

/** A checkbox's mark, once it is what it should be: some pages ask their server first. */
async function markOf(s: Scope, el: Found, should: boolean): Promise<boolean | undefined> {
  for (const until = Date.now() + MARK_MS; ; await sleep(STEP_MS, s.signal)) {
    const { checked } = await stateOf(s, el);
    if (checked === undefined || checked === should || Date.now() > until) return checked;
  }
}

/** What typing left in a field, when that is not the text: a mask, a length limit, a field that refused it. */
function notAsTyped(is: State, text: string, clear: boolean): string | undefined {
  const flat = (v: string) => v.replace(/\s+/g, "");
  if (is.value === undefined) return undefined;
  if (is.editable && !is.value) return undefined; // an editor that takes the text away and draws it itself
  const fine = clear ? flat(is.value) === flat(text) : flat(is.value).includes(flat(text));
  return fine ? undefined : is.value.slice(0, 200);
}

/** Gives an element the focus and types into it; without one, into what has the focus. Answers what the field holds then. */
async function typeInto(
  s: Scope,
  el: Found | null,
  o: { text: string; clear: boolean; submit: boolean; frameId?: number },
): Promise<State> {
  const { cdp } = s.d;
  const id = s.t.id;
  const { text, clear, submit } = o;
  let frameId = el?.frameId ?? o.frameId ?? 0;
  const what = el ? { ref: el.ref } : {};
  const read = () => (submit ? Promise.resolve({}) : stateOf(s, { ...what, frameId }));
  const typed = trusted(
    s.d,
    id,
    4600,
    () =>
      withCdp(
        cdp,
        id,
        async () => {
          const focus = () =>
            agentCall<{ editable: boolean; tag: string }>(id, "focus", { ...what, clear }, frameId);
          let f = await focus();
          if (!f.editable && !frameId && /^i?frame$/.test(f.tag)) {
            const inner = await focusedFrame(id);
            if (inner) {
              frameId = inner;
              f = await focus();
            }
          }
          if (!f.editable)
            throw new ToolError("invalid", `the element (${f.tag}) does not accept text`);
          if (text) await cdpType(cdp, id, text);
          const is = await read();
          if (submit) await cdpPress(cdp, id, "Enter");
          return is;
        },
        async () => {
          await agentCall(id, "type", { ...what, text, clear, submit }, frameId);
          return read();
        },
      ),
    [],
  );
  return (await allowDialog(typed)) ?? {};
}

/** Sets a checkbox, switch or radio with a click, and by script when a click does not do it. */
async function toggle(s: Scope, el: Found, on: boolean): Promise<void> {
  if (el.checked === on) return;
  await clickAt(s, el, el, PLAIN_CLICK);
  if ((await markOf(s, el, on)) === on) return;
  await setByScript(s, el, on);
  if ((await markOf(s, el, on)) !== on)
    throw new ToolError("invalid", `it stays ${on ? "unchecked" : "checked"}`);
}

const setByScript = (s: Scope, el: Found, value: unknown) =>
  agentCall(s.t.id, "form_input", { ref: el.ref, value }, el.frameId);

const isMissing = (e: unknown) => e instanceof ToolError && e.code === "no_element";

/** Picks an option of the list that belongs to `list`. Answers its name if that is not quite the one asked for. */
async function choose(s: Scope, list: Found, value: string): Promise<string | undefined> {
  const option: Spec = { name: value, frame: `f${list.frameId}`, opener: list.ref };
  const pick = async (waitMs: number) => {
    const el = await reach(s, "select", {}, option, { want: "option", waitMs });
    await clickAt(s, el, el, PLAIN_CLICK);
    await sleep(STEP_MS, s.signal);
    return el.matched;
  };
  const turn = async (start: boolean) => {
    const how = { opener: list.ref, start };
    const { moved } = await agentCall<{ moved: boolean }>(
      s.t.id,
      "turn_list",
      how,
      list.frameId,
    ).catch(() => ({ moved: false }));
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
  return done ? done.matched : pick(OPTIONS_MS - LIST_OPENS_MS);
}

/** Opens a list and picks an option; one that is not in it is typed, if the list takes that, for lists that search. */
async function openAndChoose(s: Scope, list: Found, value: string): Promise<string | undefined> {
  if (!list.open) {
    await agentCall(s.t.id, "will_open", {}, list.frameId);
    await clickAt(s, list, list, PLAIN_CLICK);
  }
  try {
    return await choose(s, list, value).catch(async (e) => {
      if (list.control !== "suggest" || !isMissing(e)) throw e;
      await typeInto(s, list, { text: value, clear: true, submit: false });
      return choose(s, list, value);
    });
  } catch (e) {
    await closeList(s);
    throw e;
  }
}

const closeList = (s: Scope) =>
  trusted(s.d, s.t.id, 1000, () => cdpPress(s.d.cdp, s.t.id, "Escape"), []).catch(() => undefined);

/** Picks several options. Some lists stay open for the next one, others close after each. */
async function chooseAll(s: Scope, list: Found, values: string[]): Promise<void> {
  const spec: Spec = { ref: refOf(list) };
  for (const v of values) await openAndChoose(s, await ready(s, spec, { exists: true }), v);
  if ((await ready(s, spec, { exists: true })).open) await closeList(s);
}

/** Types a date or time into a field made of parts (month, day, year), each into its own. A date may be given as 2030-05-06. */
async function fillSections(s: Scope, el: Found, value: string): Promise<string | undefined> {
  const { sections } = await agentCall<{
    sections: Array<{ ref: string; name: string; max: number }>;
  }>(s.t.id, "sections", { ref: el.ref }, el.frameId);
  let parts = value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value);
  if (iso) parts = sections.map(({ max }) => (max > 31 ? iso[1]! : max === 12 ? iso[2]! : iso[3]!));
  if (parts.length !== sections.length)
    throw new ToolError(
      "invalid",
      `it has the parts ${sections.map((p) => p.name).join(", ")}: pass a value for each, in this order`,
    );
  await aim(s, "type", {}, el);
  const id = s.t.id;
  for (const [i, { ref }] of sections.entries()) {
    // Clicked as a user does: such a field keeps track of the part by itself, and setting the focus or the caret confuses it.
    const part = await ready(s, { ref: refOf({ ref, frameId: el.frameId }) }, { exists: true });
    await clickAt(s, part, part, PLAIN_CLICK);
    const text = parts[i]!;
    await trusted(
      s.d,
      id,
      1000,
      () =>
        withCdp(
          s.d.cdp,
          id,
          () => cdpType(s.d.cdp, id, text),
          async () => void (await agentCall(id, "type", { ref, text, clear: false }, el.frameId)),
        ),
      [],
    );
  }
  const { value: holds = "" } = await stateOf(s, el);
  const same = (a: string, b = "") => a === b || (/^\d+$/.test(a) && Number(a) === Number(b)); // "05" and "5"
  return holds.split(" ").every((part, i) => same(part, parts[i]))
    ? undefined
    : `holds ${JSON.stringify(holds)}`;
}

const ON = /^(true|yes|on|checked|1)$/i;
const OFF = /^(false|no|off|unchecked|0|)$/i;

/** Fills in one field of a form, the way its kind takes it. Answers what is worth knowing about it. */
async function fillIn(
  s: Scope,
  field: Spec,
  value: string | string[],
): Promise<string | undefined> {
  const text = str(value);
  // The label may be that of a group: "Size" over the radio buttons Small and Large.
  const choice = (name: string): Spec => ({ name, near: field.name, want: "toggle" });
  if (Array.isArray(value)) {
    const list = await ready(s, field, { want: "control", exists: true, waitMs: 0 }).catch(
      () => null,
    );
    if (list?.control === "list" || list?.control === "suggest") {
      await chooseAll(s, await reach(s, "select", {}, { ref: refOf(list) }), value);
      return undefined;
    }
    if (list?.control !== "select") {
      if (!field.name) throw new ToolError("invalid", "it does not take several values");
      for (const v of value) await toggle(s, await reach(s, "click", {}, choice(v)), true);
      return undefined;
    }
  }
  const el = await ready(s, field.name && !Array.isArray(value) ? [field, choice(value)] : field, {
    want: "control",
    exists: true,
  });
  const it: Spec = { ref: refOf(el) };
  switch (el.control) {
    case "file":
      throw new ToolError("invalid", "it takes a file: use chrome_upload");
    case "checkbox":
    case "radio": {
      const on = el.by !== field || ON.test(text);
      if (!on && !OFF.test(text))
        throw new ToolError("invalid", "it is a checkbox: pass true or false");
      if (!el.hidden && !el.behind) {
        await toggle(s, await reach(s, "click", {}, it), on);
        return undefined;
      }
      await aim(s, "click", {}, el);
      await setByScript(s, el, on);
      return undefined;
    }
    case "select":
    case "value":
      await aim(s, "select", {}, el);
      await setByScript(s, el, value);
      return undefined;
    case "sections":
      return fillSections(s, await reach(s, "type", {}, it), text);
    case "list": {
      const picked = await openAndChoose(s, await reach(s, "select", {}, it), text);
      return picked && `picked ${picked}`;
    }
    default: {
      const at = await reach(s, "type", {}, it);
      if (el.control === "suggest") await agentCall(s.t.id, "will_open", {}, el.frameId);
      const is = await typeInto(s, at, { text, clear: true, submit: false });
      if (el.control !== "suggest") {
        const holds = notAsTyped(is, text, true);
        return holds === undefined ? undefined : `holds ${JSON.stringify(holds)}`;
      }
      return choose(s, at, text).then(
        (picked) => picked && `picked ${picked}`,
        (e: unknown) => {
          if (isMissing(e)) return "typed, but no suggestion with these words came up";
          throw e;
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
      };
      modMask(args.modifiers); // validated first: a bad name must not click
      const at = hasTarget(args) ? null : pointIn(args);
      const el = at ? null : await reach(s, "click", args, args, { force: args.force === true });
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
      const holds = notAsTyped(await typeInto(s, el, o), o.text, o.clear);
      return {
        typed: true,
        ...(el?.matched ? { matched: el.matched } : {}),
        ...(holds !== undefined
          ? { value: holds, note: "the field does not hold exactly what was typed" }
          : {}),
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
          d,
          id,
          2500,
          () =>
            withCdp(
              cdp,
              id,
              async () => {
                for (let r = 0; r < repeat; r++) for (const k of keys) await cdpPress(cdp, id, k);
              },
              async () => void (await agentCall(id, "press", { key, repeat })),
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
        const list = await reach(s, "select", args, { ref: refOf(el) });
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
      await aim(s, "select", args, el);
      const { selected } = await agentCall<{ selected: string }>(
        s.t.id,
        "select",
        { ref: el.ref, value: args.value, label: args.label },
        el.frameId,
      );
      return { selected, ...(el.matched ? { matched: el.matched } : {}) };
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
      return setByScript(s, el, args.value);
    }),

    "browser.fill": tabTool(d, "browser.fill", {}, async (args, s) => {
      const fields = Array.isArray(args.fields) ? (args.fields as ToolArgs[]) : [];
      if (!fields.length) throw new ToolError("invalid", "fields is required: [{name, value}, …]");
      // The cursor goes from field to field as quickly as in a batch.
      const steps: Scope = { ...s, ctx: { ...s.ctx, batch: s.ctx.batch ?? { more: true } } };
      const filled: string[] = [];
      const notes: Record<string, string> = {};
      const failed: string[] = [];
      for (const { value, ...field } of fields) {
        const name = str(field.name ?? field.ref ?? field.selector);
        try {
          if (!hasTarget(field)) throw new ToolError("invalid", "pass name, ref or selector");
          if (value == null) throw new ToolError("invalid", "pass value or values");
          const note = await fillIn(
            steps,
            field,
            Array.isArray(value) ? value.map(str) : str(value),
          );
          filled.push(name);
          if (note) notes[name] = note;
        } catch (e) {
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
        d,
        id,
        2500 + ms,
        () =>
          withCdp(
            cdp,
            id,
            async () => {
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
