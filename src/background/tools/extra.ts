// Multi-step and pointer tools: browser.batch (many steps, one round trip), browser.draw (smooth pointer strokes),
// browser.mouse (raw pointer primitives) and browser.handoff (hand the tab to the user until they press Continue).
import { type ToolArgs, type ToolContext, ToolError, type ToolFn } from "../dispatcher";
import { type ToolDeps, num, str, tabTool, trusted, withCdp } from "./common";
import { modMask } from "./keymap";
import { agentCall } from "./page";
import { sleep, tabUrl } from "./tabs";

export interface Point {
  x: number;
  y: number;
}

const MAX_DRAW_MS = 10_000;
const MAX_STEPS = 2_000;
const MAX_STROKES = 50;
/** How often a stroke being drawn moves the on-page cursor (about 25 times a second). */
const FOLLOW_MS = 40;
const STROKE_GAP_MS = 20;
const MAX_HANDOFF_MS = 900_000;

/** Pending browser.handoff calls by tab: the overlay's Continue button resolves them (index.ts "handoff-continue"). */
export const handoffs = new Map<number, () => void>();
/** Mouse buttons browser.mouse holds down per tab (CDP bitmask), so a later move/up reports them. */
export const heldButtons = new Map<number, number>();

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
const needsDebugger = (tool: string) => async (): Promise<never> => {
  throw new ToolError(
    "not_allowed",
    `${tool} needs Chrome's debugger on this tab (it is not available right now)`,
  );
};

/** What a batch step may run: the same steps as chrome_batch (src/mcp/tools.ts BATCH_STEPS), whoever sends the batch. */
export const BATCH_TOOLS = new Set(
  [
    "navigate",
    "click",
    "type",
    "press",
    "hover",
    "select",
    "scroll",
    "drag",
    "form_input",
    "mouse",
    "draw",
    "wait",
    "dialog",
    "snapshot",
    "text",
    "find",
  ].map((n) => `browser.${n}`),
);

export interface BatchStepResult {
  tool: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

const TRUSTED_BATCH_TOOLS = new Set([
  "browser.click",
  "browser.type",
  "browser.press",
  "browser.hover",
  "browser.drag",
  "browser.mouse",
  "browser.draw",
]);

/**
 * browser.batch: steps in order, fail-fast unless continueOnError. Every step runs against the batch's `tab` unless it names
 * its own: a step that opens a new tab does not move later steps there (the result echoes the batch `tab`).
 */
export async function runBatch(
  tools: Record<string, ToolFn>,
  args: ToolArgs,
  ctx: ToolContext,
  d?: ToolDeps,
) {
  const steps = args.steps;
  if (!Array.isArray(steps) || steps.length === 0)
    throw new ToolError("invalid", "steps must be a non-empty array of {tool, args}");
  if (steps.length > 50) throw new ToolError("invalid", "at most 50 steps per batch");
  const tab = args.tab;
  const results: BatchStepResult[] = [];
  // Each step reports where the tab is; say it again only when it changed (a long batch repeated it for every click).
  let page = "";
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

  // Resolve the shared batch tab once so we hold a single `trusted()` lock across all steps on that tab instead of
  // toggling `agentCall("busy")` + overlay click-through twice per step.
  let batchTabId: number | undefined;
  if (d) {
    const resolved = await d.workspace.resolveTab(tab).catch(() => null);
    if (resolved?.id != null) batchTabId = resolved.id;
  }
  const needsTrustedLock =
    d != null &&
    batchTabId != null &&
    steps.some((raw) => {
      const named = str((raw as { tool?: unknown } | null)?.tool);
      const tool = !named || tools[named] || named.includes(".") ? named : `browser.${named}`;
      return TRUSTED_BATCH_TOOLS.has(tool);
    });

  const runSteps = async (trustedTabId?: number) => {
    for (const [i, raw] of steps.entries()) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      const step = (raw ?? {}) as { tool?: unknown; args?: unknown };
      const named = str(step.tool);
      const tool = !named || tools[named] || named.includes(".") ? named : `browser.${named}`;
      const stepArgs =
        step.args && typeof step.args === "object" && !Array.isArray(step.args)
          ? (step.args as ToolArgs)
          : {};
      let r: BatchStepResult;
      const fn = tools[tool];
      if (tool === "browser.batch")
        r = {
          tool,
          ok: false,
          error: { code: "invalid", message: "browser.batch cannot be nested" },
        };
      else if (!fn)
        r = {
          tool,
          ok: false,
          error: { code: "unknown_tool", message: `no tool ${JSON.stringify(tool)}` },
        };
      else if (!BATCH_TOOLS.has(tool))
        r = {
          tool,
          ok: false,
          error: {
            code: "not_allowed",
            message: `${tool} cannot run in a batch: call it on its own`,
          },
        };
      else {
        try {
          const result = await fn(
            { ...(tab != null ? { tab } : {}), ...stepArgs },
            {
              ...ctx,
              callId: `${ctx.callId}#${i}`,
              tool,
              batch: {
                step: i,
                total: steps.length,
                last: i === steps.length - 1,
                tabId: batchTabId,
                trustedTabId,
              },
            },
          );
          r = { tool, ok: true, result: samePage(result) };
        } catch (e) {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          r = {
            tool,
            ok: false,
            error:
              e instanceof ToolError
                ? { code: e.code, message: e.message }
                : { code: "invalid", message: (e as Error)?.message ?? String(e) },
          };
        }
      }
      results.push(r);
      if (!r.ok && args.continueOnError !== true) break;
    }
  };

  if (needsTrustedLock && d && batchTabId != null) {
    await trusted(d, batchTabId, 6000, () => runSteps(batchTabId), ctx);
  } else {
    await runSteps(undefined);
  }

  const ok = results.length === steps.length && results.every((r) => r.ok);
  let snapshot: unknown;
  if (args.snapshot === true && tools["browser.snapshot"]) {
    snapshot = await tools["browser.snapshot"](
      { ...(tab != null ? { tab } : {}), interactiveOnly: args.interactiveOnly !== false },
      { ...ctx, tool: "browser.snapshot" },
    ).catch((e: Error) => ({
      error: { code: e instanceof ToolError ? e.code : "invalid", message: e.message },
    }));
  }
  return {
    ok,
    results,
    ...(tab != null ? { tab } : {}),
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
    "browser.batch": (args, ctx) => runBatch(tools, args, ctx, d),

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
        .cursor(id, { action: "drag", labelKey: "drawing", x: first.x, y: first.y })
        .catch(() => 0);
      // Nobody sees the cursor in a background tab: no waiting for it, and no messages to the page for every move.
      const shown = await chrome.tabs.get(id).then(
        (t) => t.active,
        () => false,
      );
      if (shown && arrive) await sleep(Math.min(arrive, 500), s.signal);
      let shownAt = 0;
      const follow = (p: { x: number; y: number }, force = false) => {
        const now = Date.now();
        if (!force && now - shownAt < FOLLOW_MS) return;
        shownAt = now;
        if (!shown) return;
        void d.workspace
          .cursor(id, { action: "drag", labelKey: "drawing", x: p.x, y: p.y, live: true })
          .catch(() => 0);
      };
      await trusted(
        d,
        id,
        (duration + STROKE_GAP_MS) * paths.length + 3000,
        () =>
          withCdp(
            cdp,
            id,
            async () => {
              for (const path of paths) {
                const pause = duration / Math.max(1, path.length - 1);
                await mouse(id, "mouseMoved", path[0]!, "none", 0, modifiers);
                follow(path[0]!, true);
                await mouse(id, "mousePressed", path[0]!, button, BUTTONS[button]!, modifiers);
                let at = path[0]!;
                try {
                  let owed = 0;
                  for (const p of path.slice(1)) {
                    await mouse(id, "mouseMoved", p, button, BUTTONS[button]!, modifiers);
                    follow(p);
                    at = p;
                    owed += pause;
                    if (owed >= 8) {
                      // sleep in >= 8 ms slices: timers are not finer than that
                      await sleep(owed, s.signal);
                      owed = 0;
                    }
                  }
                } finally {
                  // Also on abort / error: a button left down would turn the user's next move into a drag.
                  await mouse(id, "mouseReleased", at, button, 0, modifiers).catch(() => undefined);
                  follow(at, true);
                }
                // A frame between strokes: apps that read input once per frame would merge this release with the next press.
                await sleep(STROKE_GAP_MS, s.signal);
              }
            },
            needsDebugger("browser.draw"),
          ),
        s.ctx,
      );
      return {
        drawn: true,
        strokes: paths.length,
        points: paths.reduce((n, p) => n + p.length, 0),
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
      // Chrome reports `buttons` as given, so carry what earlier down/up calls left pressed (a move after down is a drag).
      const held = heldButtons.get(id) ?? 0;
      const after =
        action === "down"
          ? held | BUTTONS[button]!
          : action === "up"
            ? held & ~BUTTONS[button]!
            : held;
      const buttons = num(args.buttons) ?? after;
      const moveButton = Object.keys(BUTTONS).find((k) => buttons & BUTTONS[k]!) ?? "none";
      // While a button is held (a drag made of several calls) the cursor tracks the pointer instead of gliding each time.
      const dragging = after !== 0;
      await d.workspace
        .cursor(
          id,
          dragging
            ? { action: "drag", labelKey: "dragAny", x, y, live: true }
            : { action: "move", x, y },
        )
        .catch(() => 0);
      await trusted(
        d,
        id,
        1500,
        () =>
          withCdp(
            cdp,
            id,
            async () => {
              return mouse(
                id,
                type,
                { x, y },
                action === "move" ? moveButton : button,
                buttons,
                modifiers,
              );
            },
            needsDebugger("browser.mouse"),
          ),
        s.ctx,
      );
      if (after) heldButtons.set(id, after);
      else heldButtons.delete(id);
      return { ok: true, action, x, y, buttons: after };
    }),

    "browser.handoff": handoff,
  };
}
