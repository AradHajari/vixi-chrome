// Multi-step and pointer tools: browser.batch (many steps, one round trip), browser.draw (smooth pointer strokes),
// browser.mouse (raw pointer primitives) and browser.handoff (hand the tab to the user until they press Continue).
import { type ToolArgs, type ToolContext, ToolError, type ToolFn } from "../dispatcher";
import { CdpDialogOpen } from "./cdp";
import {
  ACTS,
  READS,
  type ToolDeps,
  needsDebugger,
  num,
  requestsSince,
  str,
  strokeArea,
  tabTool,
  trusted,
  withCdpAction,
} from "./common";
import { BATCH_STEPS, MAX_BATCH } from "../../shared/batch";
import { modMask } from "./keymap";
import { MAX_GLIDE_MS, follower, isShown } from "./cursor";
import { agentCall } from "./page";
import { sleep, tabUrl } from "./tabs";

export interface Point {
  x: number;
  y: number;
}

const MAX_DRAW_MS = 10_000;
const MAX_STEPS = 2_000;
const MAX_STROKES = 50;
const STROKE_GAP_MS = 20;
const MAX_HANDOFF_MS = 900_000;

/** Pending browser.handoff calls by tab: the overlay's Continue button resolves them (index.ts "handoff-continue"). */
export const handoffs = new Map<number, () => void>();
/** Mouse buttons browser.mouse holds down per tab, tied to the CDP session that accepted them. */
export const heldButtons = new Map<number, { sessionId: number; buttons: number }>();

type TabEvents = {
  onUpdated: typeof chrome.tabs.onUpdated;
  onRemoved: typeof chrome.tabs.onRemoved;
};

/**
 * Waits for the user's Continue on `tabId`, re-showing the banner whenever the page (re)loads (a navigation wipes the
 * overlay). Every listener and timer is gone once it settles.
 */
export function waitForHandoff(
  tabId: number,
  ms: number,
  signal: AbortSignal,
  reshow: () => Promise<unknown>,
  tabs: TabEvents = chrome.tabs,
): Promise<"continue" | "timeout" | "abort" | "tab_closed"> {
  return new Promise((resolve) => {
    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
      if (id === tabId && info.status === "complete") void reshow().catch(() => undefined);
    };
    const onRemoved = (id: number) => {
      if (id === tabId) done("tab_closed");
    };
    const onAbort = () => done("abort");
    const timer = setTimeout(() => done("timeout"), ms);
    function done(outcome: "continue" | "timeout" | "abort" | "tab_closed") {
      clearTimeout(timer);
      tabs.onUpdated.removeListener(onUpdated);
      tabs.onRemoved.removeListener(onRemoved);
      signal.removeEventListener("abort", onAbort);
      if (handoffs.get(tabId) === cont) handoffs.delete(tabId);
      resolve(outcome);
    }
    const cont = () => done("continue");
    handoffs.set(tabId, cont);
    tabs.onUpdated.addListener(onUpdated);
    tabs.onRemoved.addListener(onRemoved);
    if (signal.aborted) done("abort");
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The points a stroke passes through, first and last included. Linear: straight segments. Smooth: a Catmull-Rom spline
 * through every point. `steps` is the number of moves after the first point (default: one per ~6 px of path).
 */
export function drawPath(points: Point[], o: { smooth?: boolean; steps?: number } = {}): Point[] {
  if (points.length < 2) return points.map((p) => ({ ...p }));
  const lens = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.y - points[i]!.y));
  const total = lens.reduce((a, b) => a + b, 0);
  const steps = Math.max(
    points.length - 1,
    Math.min(MAX_STEPS, Math.floor(o.steps ?? Math.ceil(total / 6))),
  );
  const out: Point[] = [{ ...points[0]! }];
  for (let i = 0; i < lens.length; i++) {
    const n = Math.max(1, Math.round(total ? (steps * lens[i]!) / total : steps / lens.length));
    const p0 = points[i - 1] ?? points[i]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = points[i + 2] ?? p2;
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      if (!o.smooth) {
        out.push({ x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t });
        continue;
      }
      const t2 = t * t;
      const t3 = t2 * t;
      const cr = (a: number, b: number, c: number, d: number) =>
        0.5 *
        (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push({ x: cr(p0.x, p1.x, p2.x, p3.x), y: cr(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  const last = points[points.length - 1]!;
  out[out.length - 1] = { ...last };
  return out.map((p) => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 }));
}

/** How far (px) a stroke may stray from its path. */
const SHAPE_TOLERANCE = 1;

/**
 * The points of a path that hold its shape: without them, straight lines between the rest would stray further than the
 * tolerance (Douglas-Peucker). Corners, and as many points of a curve as it takes to look round.
 */
export function shapePoints(path: Point[], tolerance = SHAPE_TOLERANCE): Set<number> {
  const keep = new Set([0, path.length - 1]);
  const spans: [number, number][] = [[0, path.length - 1]];
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [from, to] = span;
    const a = path[from]!;
    const b = path[to]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length2 = dx * dx + dy * dy;
    let farthest = -1;
    let most = tolerance;
    for (let i = from + 1; i < to; i++) {
      const p = path[i]!;
      // To the nearest point of the segment, not of the line through it: a loop ends where it began.
      const t = length2
        ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2))
        : 0;
      const off = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
      if (off > most) {
        most = off;
        farthest = i;
      }
    }
    if (farthest < 0) continue;
    keep.add(farthest);
    spans.push([from, farthest], [farthest, to]);
  }
  return keep;
}

function parsePoints(v: unknown, what: string): Point[] {
  if (!Array.isArray(v) || v.length < 2)
    throw new ToolError("invalid", `${what} needs at least 2 points [{x, y}, …]`);
  return v.map((p, i) => {
    const x = num((p as Point | null)?.x);
    const y = num((p as Point | null)?.y);
    if (x == null || y == null)
      throw new ToolError("invalid", `${what}[${i}] needs numeric x and y`);
    return { x, y };
  });
}

const BUTTONS: Record<string, number> = { left: 1, right: 2, middle: 4 };
const buttonOf = (v: unknown) => {
  const b = str(v) || "left";
  if (!(b in BUTTONS)) throw new ToolError("invalid", "button must be left, right or middle");
  return b;
};
export interface BatchStepResult {
  tool: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

/** The pictures of one batch, in base64 characters: they travel in one message (connection.ts). */
const MAX_PICTURES = 6_000_000;

const asError = (e: unknown) => ({
  code: e instanceof ToolError ? e.code : "invalid",
  message: (e as Error)?.message ?? String(e),
});

/** The page as an outline, for a call that changes the page and was asked to show it. */
export const outline = (tools: Record<string, ToolFn>, args: ToolArgs, ctx: ToolContext) =>
  tools["browser.snapshot"]!(
    { ...args, interactiveOnly: args.interactiveOnly !== false },
    { ...ctx, tool: "browser.snapshot" },
  ).catch((e: Error) => ({ error: asError(e) }));

/**
 * browser.batch: steps in order, up to the first that fails unless continueOnError. Every step runs in the batch's `tab`
 * unless it names its own: a step that opens a new tab does not move the later ones there.
 */
export async function runBatch(
  tools: Record<string, ToolFn>,
  args: ToolArgs,
  ctx: ToolContext,
  lastRequest: () => number = () => 0,
) {
  const { steps, tab } = args;
  if (!Array.isArray(steps) || steps.length === 0)
    throw new ToolError("invalid", "steps must be a non-empty array of {tool, args}");
  if (steps.length > MAX_BATCH)
    throw new ToolError("invalid", `at most ${MAX_BATCH} steps per batch`);
  const inTab = tab != null ? { tab } : {};
  let pictures = 0;
  let acted: { since: number; actedAt?: number } | undefined; // until a step has waited for the page (settle.ts)
  // Each step reports where the tab is; say it again only when it changed (a long batch repeated it for every click).
  let page = "";
  const enter = (step: number, tab: unknown) => {
    if (tab != null && Number.isInteger(Number(tab))) ctx.enter?.(Number(tab), step);
  };
  const samePage = (result: unknown) => {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const { url, title, ...rest } = result as Record<string, unknown>;
    if (typeof url !== "string") return result;
    const key = `${url}\n${String(title ?? "")}`;
    if (key !== page) {
      page = key;
      return result;
    }
    return rest;
  };

  const runStep = async (raw: unknown, i: number): Promise<BatchStepResult> => {
    const step = (raw ?? {}) as { tool?: unknown; args?: unknown };
    const named = str(step.tool);
    const tool = !named || tools[named] || named.includes(".") ? named : `browser.${named}`;
    const refused = (code: string, message: string) => ({
      tool,
      ok: false,
      error: { code, message },
    });
    if (tool === "browser.batch") return refused("invalid", "browser.batch cannot be nested");
    const fn = tools[tool];
    if (!fn) return refused("unknown_tool", `no tool ${JSON.stringify(tool)}`);
    if (!BATCH_STEPS.has(tool.replace(/^browser\./, "")))
      return refused("not_allowed", `${tool} cannot run in a batch: call it on its own`);
    const stepArgs: ToolArgs = {
      ...inTab,
      ...(step.args && typeof step.args === "object" && !Array.isArray(step.args)
        ? (step.args as ToolArgs)
        : {}),
    };
    if (tool === "browser.screenshot" && pictures > MAX_PICTURES)
      return refused("invalid", "too many pictures for one batch: take the rest in another");
    if (i > 0) enter(i, stepArgs.tab);
    const before = lastRequest();
    const more = i < steps.length - 1;
    const batch: ToolContext["batch"] = { more, ...acted };
    const stepCtx: ToolContext = { ...ctx, callId: `${ctx.callId}#${i}`, tool, batch };
    try {
      const result = samePage(await fn(stepArgs, stepCtx));
      if (tool === "browser.screenshot")
        pictures += str((result as { data?: unknown }).data).length;
      return { tool, ok: true, result };
    } catch (e) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      return { tool, ok: false, error: asError(e) };
    } finally {
      if (ACTS.has(tool))
        acted = {
          since: acted?.since ?? before,
          ...(batch.settled ? {} : { actedAt: Date.now() }),
        };
      else if (READS.has(tool)) acted = undefined;
    }
  };

  const results: BatchStepResult[] = [];
  let held = false; // the user pressed Stop or Take over: that ends the batch, continueOnError or not
  for (const [i, raw] of steps.entries()) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    const r = await runStep(raw, i);
    results.push(r);
    held =
      r.error?.code === "user_stopped" ||
      r.error?.code === "user_took_over" ||
      r.error?.code === "outcome_unknown";
    if (held || (!r.ok && args.continueOnError !== true)) break;
  }
  const withSnapshot = args.snapshot === true && !held;
  if (withSnapshot) enter(steps.length, tab);
  const snapshot = withSnapshot
    ? await outline(
        tools,
        { ...inTab, interactiveOnly: args.interactiveOnly },
        { ...ctx, batch: { more: false, ...acted } },
      )
    : undefined;
  return {
    ok: results.length === steps.length && results.every((r) => r.ok),
    results,
    ...inTab,
    ...(snapshot !== undefined ? { snapshot } : {}),
  };
}

export function extraTools(d: ToolDeps, tools: Record<string, ToolFn>): Record<string, ToolFn> {
  const { cdp } = d;
  const mouse = (
    tabId: number,
    type: string,
    p: Point,
    button: string,
    buttons: number,
    modifiers: number,
  ) =>
    cdp.send(tabId, "Input.dispatchMouseEvent", {
      type,
      x: p.x,
      y: p.y,
      button,
      buttons,
      modifiers,
      ...(type === "mouseMoved" ? {} : { clickCount: 1 }),
    });

  const handoff = tabTool(d, "browser.handoff", { quiet: true }, async (args, s) => {
    const id = s.t.id;
    const ms = Math.min(MAX_HANDOFF_MS, Math.max(1000, num(args.timeoutMs) ?? 300_000));
    const message = str(args.message).slice(0, 300);
    const show = () => d.workspace.handoff(id, true, message);
    if (handoffs.has(id))
      throw new ToolError("invalid", "a handoff is already waiting for the user on this tab");
    const waiting = waitForHandoff(id, ms, s.signal, show);
    // The user has to see the tab to do their part.
    await d.workspace.focusTab(id);
    await show();
    const outcome = await waiting;
    if (outcome !== "tab_closed") await d.workspace.handoff(id, false).catch(() => undefined);
    if (outcome === "abort") throw s.signal.reason;
    if (outcome === "timeout") return { continued: false, timedOut: true };
    if (outcome === "tab_closed") return { continued: false, reason: "tab_closed" };
    const t = await chrome.tabs.get(id).catch(() => null);
    return { continued: true, url: t ? tabUrl(t) : "", title: t?.title ?? "" };
  });

  return {
    "browser.batch": async (args, ctx) => {
      // Its last step may come long after the first.
      for (const step of Array.isArray(args.steps) ? args.steps : [])
        d.workspace.touch((step as { args?: ToolArgs } | null)?.args?.tab);
      // Settled once, before the first step: a closed tab fails the call, and no step can land in another tab.
      const perStep =
        args.tab == null &&
        Array.isArray(args.steps) &&
        args.steps.every((st) => (st as { args?: ToolArgs } | null)?.args?.tab != null);
      const tab = perStep ? undefined : String((await d.workspace.resolveTab(args.tab)).id);
      if (!tab) return runBatch(tools, args, ctx);
      const id = Number(tab);
      const lastRequest = () => (cdp.hasLog(id) ? cdp.log(id).lastSeq : 0);
      const since = lastRequest();
      const res = await runBatch(tools, { ...args, tab }, ctx, lastRequest);
      return { ...res, ...requestsSince(d, id, since) };
    },

    "browser.draw": tabTool(d, "browser.draw", {}, async (args, s) => {
      const id = s.t.id;
      if (Array.isArray(args.strokes) && args.strokes.length === 0)
        throw new ToolError("invalid", "strokes needs at least one stroke");
      if (Array.isArray(args.strokes) && args.strokes.length > MAX_STROKES)
        throw new ToolError(
          "invalid",
          `at most ${MAX_STROKES} strokes per call (got ${args.strokes.length}): split them over several calls`,
        );
      const strokes = Array.isArray(args.strokes)
        ? args.strokes.map((st, i) => parsePoints(st, `strokes[${i}]`))
        : [parsePoints(args.points, "points")];
      const button = buttonOf(args.button);
      const modifiers = modMask(args.modifiers);
      const duration = Math.min(MAX_DRAW_MS, Math.max(0, num(args.durationMs) ?? 400));
      const paths = strokes.map((pts) =>
        drawPath(pts, { smooth: args.smooth === true, steps: num(args.steps) }),
      );
      const first = paths[0]![0]!;
      // What each stroke starts on, so a stroke that began on a border or toolbar is visible without a screenshot.
      const starts: Record<string, number> = {};
      const hits = await Promise.all(
        paths.map((p) =>
          agentCall<{ hit: string }>(id, "at", { x: p[0]!.x, y: p[0]!.y }).then(
            (r) => r.hit,
            () => "",
          ),
        ),
      );
      for (const hit of hits) starts[hit || "?"] = (starts[hit || "?"] ?? 0) + 1;
      // The cursor glides to the first point and the pen waits for it; from there it follows the pen (follow below).
      const arrive = await d.workspace
        .cursor(id, s.ctx.session, {
          action: "drag",
          labelKey: "drawing",
          x: first.x,
          y: first.y,
        })
        .catch(() => 0);
      if (arrive && (await isShown(id))) await sleep(Math.min(arrive, MAX_GLIDE_MS), s.signal);
      const follow = await follower(s, "drawing");
      let drawnStrokes = 0;
      let drawnPoints = 0;
      await trusted(
        s,
        (duration + STROKE_GAP_MS) * paths.length + 3000,
        () =>
          withCdpAction(
            s,
            "draw",
            async (commit) => {
              commit();
              for (const path of paths) {
                await mouse(id, "mouseMoved", path[0]!, "none", 0, modifiers);
                follow(path[0]!, true);
                await mouse(id, "mousePressed", path[0]!, button, BUTTONS[button]!, modifiers);
                let at = path[0]!;
                // Chrome gives a page one move per frame, the latest, and answers when it has. Waiting for every answer
                // would cost a frame per point whatever the duration; waiting for none would cut corners off a quick
                // curve. So the moves go out by the clock, and only the points that hold the shape are waited for.
                const shape = shapePoints(path);
                const started = performance.now();
                const moves: Promise<unknown>[] = [];
                let strokeErr: unknown;
                let strokeFailed = false;
                try {
                  for (let i = 1; i < path.length; i++) {
                    s.signal.throwIfAborted();
                    at = path[i]!;
                    const sent = mouse(id, "mouseMoved", at, button, BUTTONS[button]!, modifiers);
                    sent.catch(() => undefined); // reported below
                    moves.push(sent);
                    follow(at);
                    if (shape.has(i)) await sent;
                    const early = started + (duration * i) / (path.length - 1) - performance.now();
                    if (early >= 8) await sleep(early, s.signal); // timers are not finer than that
                  }
                  await Promise.all(moves);
                } catch (e) {
                  strokeFailed = true;
                  strokeErr = e;
                }
                // Also on abort / error: a button left down would turn the user's next move into a drag.
                // If the stroke succeeded, propagate a failed release as `outcome_unknown`, except a dialog opened by mouse-up.
                let dialogOpened = false;
                try {
                  await mouse(id, "mouseReleased", at, button, 0, modifiers);
                } catch (e) {
                  if (e instanceof CdpDialogOpen) dialogOpened = true;
                  else if (!strokeFailed) throw e;
                } finally {
                  follow(at, true);
                }
                if (strokeFailed) throw strokeErr;
                drawnStrokes += 1;
                drawnPoints += path.length;
                if (dialogOpened) break;
                // A frame between strokes: apps that read input once per frame would merge this release with the next press.
                await sleep(STROKE_GAP_MS, s.signal);
              }
            },
            async () => needsDebugger(cdp, id, "browser.draw"),
          ),
        paths.map(strokeArea),
      );
      return {
        drawn: true,
        strokes: drawnStrokes,
        points: drawnPoints,
        starts_on: starts,
      };
    }),

    "browser.mouse": tabTool(d, "browser.mouse", {}, async (args, s) => {
      const id = s.t.id;
      const action = str(args.action);
      const x = num(args.x);
      const y = num(args.y);
      if (x == null || y == null) throw new ToolError("invalid", "x and y are required");
      const button = buttonOf(args.button);
      const modifiers = modMask(args.modifiers);
      const type =
        action === "move"
          ? "mouseMoved"
          : action === "down"
            ? "mousePressed"
            : action === "up"
              ? "mouseReleased"
              : "";
      if (!type) throw new ToolError("invalid", "action must be move, down or up");
      const nextMask = (held: number) =>
        action === "down"
          ? held | BUTTONS[button]!
          : action === "up"
            ? held & ~BUTTONS[button]!
            : held;
      const heldFor = (sid: number | null) => {
        const entry = heldButtons.get(id);
        return sid != null && entry?.sessionId === sid ? entry.buttons : 0;
      };
      // While a button is held (a drag made of several calls) the cursor tracks the pointer instead of gliding each time.
      const previewAfter = nextMask(heldFor(cdp.sessionOf(id)));
      const dragging = previewAfter !== 0;
      await d.workspace
        .cursor(
          id,
          s.ctx.session,
          dragging
            ? { action: "drag", labelKey: "dragAny", x, y, live: true }
            : { action: "move", x, y },
        )
        .catch(() => 0);
      let finalAfter = previewAfter;
      try {
        await trusted(
          s,
          1500,
          () =>
            withCdpAction(
              s,
              "mouse",
              async (commit) => {
                const sid = cdp.sessionOf(id);
                const held = heldFor(sid);
                const after = nextMask(held);
                const buttons = num(args.buttons) ?? after;
                const moveButton =
                  Object.keys(BUTTONS).find((k) => buttons & BUTTONS[k]!) ?? "none";
                finalAfter = after;
                commit();
                await mouse(
                  id,
                  type,
                  { x, y },
                  action === "move" ? moveButton : button,
                  buttons,
                  modifiers,
                );
                if (sid != null && cdp.sessionOf(id) === sid) {
                  if (after) heldButtons.set(id, { sessionId: sid, buttons: after });
                  else heldButtons.delete(id);
                }
              },
              async () => needsDebugger(cdp, id, "browser.mouse"),
            ),
          [strokeArea([{ x, y }])],
        );
      } catch (e) {
        if (
          (e instanceof ToolError && e.code === "outcome_unknown") ||
          (e instanceof CdpDialogOpen && action === "up")
        )
          heldButtons.delete(id);
        throw e;
      }
      return { ok: true, action, x, y, buttons: finalAfter };
    }),

    "browser.handoff": handoff,
  };
}
