// What a developer looks at (element source, find, console, errors, network), JavaScript dialogs, drag and drop and file
// upload.
import { type ToolArgs, ToolError, type ToolFn } from "../dispatcher";
import { CdpDialogOpen } from "./cdp";
import { afterAction, pointIn, reach } from "./act";
import {
  type ToolDeps,
  byScript,
  cdpClick,
  cdpMove,
  needsDebugger,
  num,
  str,
  tabTool,
  trusted,
  withCdpAction,
  withKeysHeld,
} from "./common";
import { aim, follower } from "./cursor";
import { modMask } from "./keymap";
import { agentCall, agentCallAll, frameOf } from "./page";
import { clipWhole, redactBody } from "../../shared/redact";
import { sleep } from "./tabs";
import { type Spec, TARGET_WAIT_MS, hasTarget, ready } from "./target";

const TEXT_MIME =
  /^(text\/|application\/(json|xml|javascript|x-javascript|ld\+json|graphql|x-www-form-urlencoded)|image\/svg)|\+json|\+xml/i;

/** Characters of a response body shown to the model. */
const MAX_BODY = 64 * 1024;
/** How often a step of a batch looks again for what is not on the page yet. */
const LOOK_MS = 200;

/** The page agent's `find` answer. */
interface Finds {
  count: number;
  shown?: number;
  note?: string;
  matches: Array<{
    ref: string;
    in_viewport: boolean;
    bits?: string[];
    rect?: unknown;
    tag?: unknown;
  }>;
}

interface Point {
  x: number;
  y: number;
}
/** An element and its place: the middle and the size of its box. */
interface Spot extends Point {
  ref: string;
  width: number;
  height: number;
  tag: string;
  /** An empty box over an object that has to be clicked before it can be dragged (page/agent.js, isPane). */
  pane: boolean;
}

const placeOf = (tabId: number, ref: string) =>
  agentCall<Omit<Spot, "ref" | "pane">>(tabId, "resolve", { ref, measure: true });

/** What is under a point of the page. */
async function spotAt(tabId: number, p: Point): Promise<Spot | null> {
  const hit = await agentCall<{ ref?: string; tag?: string; pane?: boolean }>(tabId, "at", {
    x: p.x,
    y: p.y,
    ref: true,
  });
  if (!hit.ref || /^(iframe|frame|html|body)$/.test(hit.tag ?? "")) return null;
  return { ...(await placeOf(tabId, hit.ref)), ref: hit.ref, pane: hit.pane === true };
}

const near = (a: number, b: number) => Math.abs(a - b) < 1;

/** false when `was` is still exactly where it was; null when it cannot be told (it is gone or hidden). */
async function movedSince(tabId: number, was: Spot): Promise<boolean | null> {
  const now = await placeOf(tabId, was.ref).catch(() => null);
  if (!now || (!now.width && !now.height)) return null;
  return !near(now.x, was.x) || !near(now.y, was.y);
}

/** How long an editor gets to select what was clicked. */
const SELECT_MS = 200;
/** Enough to get past the few pixels most pages ignore before they take a press for a drag. */
const NUDGE_PX = 5;

const isSpec = (v: unknown): v is Spec => !!v && typeof v === "object" && !Array.isArray(v);

export function devtoolsTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp } = d;

  const logsOf = async (tabId: number, tool: string) =>
    (await cdp.ensure(tabId)) ? cdp.log(tabId) : needsDebugger(cdp, tabId, tool);

  const tools: Record<string, ToolFn> = {
    "browser.dom": tabTool(d, "browser.dom", {}, async (args, s) => {
      const { frameId, args: fa } = frameOf(args);
      const mode = str(args.mode) || "outer_html";
      const r = await agentCall<Record<string, unknown>>(
        s.t.id,
        "dom",
        {
          ref: fa.ref,
          selector: fa.selector,
          mode,
          max_chars: num(args.max_chars),
          offset: num(args.offset),
        },
        frameId,
      );
      return { tab: String(s.t.id), ...r };
    }),

    "browser.find": tabTool(d, "browser.find", {}, async (args, s) => {
      const { frameId } = frameOf(args);
      if (args.query == null && (args.text == null || args.text === ""))
        throw new ToolError(
          "invalid",
          'pass query (describe the element: "search box", "blue Sign in button") or text (words to find on the page)',
        );
      const what = {
        text: args.text == null ? undefined : str(args.text),
        query: args.query == null ? undefined : str(args.query),
        case_sensitive: args.case_sensitive === true,
        limit: num(args.limit),
        select: args.select === true,
      };
      const look = async () => {
        const top = await agentCall<Finds>(s.t.id, "find", what, frameId);
        if (top.matches.length || frameId) return top;
        const inner = (
          await agentCallAll<Finds>(s.t.id, "find", { ...what, inner: true }).catch(() => [])
        ).filter((f) => f.result.matches.length);
        if (!inner.length) return top;
        return {
          count: inner.reduce((n, f) => n + f.result.count, 0),
          matches: inner.flatMap((f) =>
            f.result.matches.map((m) => ({ ...m, ref: `f${f.frameId}:${m.ref}` })),
          ),
        };
      };
      let found = await look();
      // What a step before this one set off may show it in a moment.
      const until = s.ctx.batch?.since == null ? 0 : Date.now() + TARGET_WAIT_MS;
      while (!found.matches.length && Date.now() < until) {
        await sleep(LOOK_MS, s.signal);
        found = await look();
      }
      const { count, shown: _, note, matches } = found;
      return {
        count,
        ...(note ? { note } : {}),
        // A match is there for its ref: where it is matters only when that is not on the screen.
        matches: matches.map(({ rect: _, tag: __, in_viewport, bits, ...m }) => ({
          ...m,
          ...(bits?.length ? { bits } : {}),
          ...(in_viewport ? {} : { in_viewport }),
        })),
      };
    }),

    "browser.console": tabTool(
      d,
      "browser.console",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await logsOf(s.t.id, "browser.console");
        const q = log.consoleQuery({
          level: str(args.level) || undefined,
          since: num(args.since),
          limit: num(args.limit),
          contains: str(args.contains) || undefined,
        });
        return {
          tab: String(s.t.id),
          ...q,
          attached_at: new Date(log.attachedAt || Date.now()).toISOString(),
        };
      },
    ),

    "browser.errors": tabTool(
      d,
      "browser.errors",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await logsOf(s.t.id, "browser.errors");
        const lim = num(args.limit) ?? 50;
        const c = log.consoleQuery({ level: "error", limit: lim });
        const n = log.networkQuery({ failedOnly: true, limit: lim });
        return {
          tab: String(s.t.id),
          console_errors: c.entries,
          console_error_count: c.total,
          failed_requests: n.requests,
          failed_request_count: n.total,
        };
      },
    ),

    "browser.network": tabTool(
      d,
      "browser.network",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await logsOf(s.t.id, "browser.network");
        if (args.request_id != null) {
          const rec = log.request(str(args.request_id));
          if (!rec)
            throw new ToolError(
              "no_element",
              `no request ${str(args.request_id)} (the list restarts on every page load; call chrome_devtools kind=network again)`,
            );
          const { requestHeaders, responseHeaders, startedMs: _, ...plain } = rec;
          const out: Record<string, unknown> = {
            request: args.headers === true ? { ...plain, requestHeaders, responseHeaders } : plain,
          };
          if (args.body === true) {
            if (!rec.finished || rec.failed)
              out.body_note = "no body: the request has not finished or it failed";
            else if (rec.id.includes("~"))
              // Chrome keeps one body for the whole chain, under this id too: that of where it ended.
              out.body_note = "no body: this was a redirect. Read the request it led to";
            else if (rec.mime && !TEXT_MIME.test(rec.mime))
              out.body_note = `not shown: ${rec.mime} is not a text type`;
            else {
              try {
                const b = await cdp.send<{ body: string; base64Encoded: boolean }>(
                  s.t.id,
                  "Network.getResponseBody",
                  { requestId: rec.id },
                );
                if (b.base64Encoded) out.body_note = "binary body not shown";
                else {
                  out.body = redactBody(clipWhole(b.body, MAX_BODY));
                  if (b.body.length > MAX_BODY) out.body_truncated = true;
                }
              } catch (e) {
                out.body_note = `the browser no longer has this body (${(e as Error).message})`;
              }
            }
          }
          return out;
        }
        const q = log.networkQuery({
          urlContains: str(args.url_contains) || undefined,
          method: str(args.method) || undefined,
          failedOnly: args.failed_only === true,
          since: num(args.since),
          limit: num(args.limit),
        });
        return { tab: String(s.t.id), ...q };
      },
    ),

    "browser.dialog": tabTool(
      d,
      "browser.dialog",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const id = s.t.id;
        // After a service-worker restart the debugger is detached and the open dialog was never logged.
        const action = str(args.action) || "status";
        if (!cdp.usable(id)) needsDebugger(cdp, id, "browser.dialog");
        const attached = action === "status" ? cdp.isAttached(id) : await cdp.ensure(id);
        const log = cdp.log(id);
        if (action === "status")
          return {
            open: !!log.dialog,
            dialog: log.dialog
              ? {
                  type: log.dialog.type,
                  message: log.dialog.message,
                  default_prompt: log.dialog.defaultPrompt,
                }
              : null,
          };
        if (action !== "accept" && action !== "dismiss")
          throw new ToolError("invalid", "action must be accept, dismiss or status");
        const none = { handled: false, note: "no dialog is open on this tab" };
        if (!log.dialog && !attached) return none;
        const dlg = log.dialog;
        try {
          await withCdpAction(
            s,
            `dialog ${action}`,
            (commit) => {
              commit();
              return cdp.send(id, "Page.handleJavaScriptDialog", {
                accept: action === "accept",
                ...(args.text != null ? { promptText: str(args.text) } : {}),
              });
            },
            async () => needsDebugger(cdp, id, "browser.dialog"),
          );
        } catch (e) {
          if (/no dialog is showing/i.test((e as Error).message)) return none;
          throw e;
        }
        await sleep(250, s.signal);
        return {
          handled: true,
          action,
          ...(dlg ? { dialog: { type: dlg.type, message: dlg.message } } : {}),
          ...(await afterAction(s)),
        };
      },
    ),

    "browser.drag": tabTool(d, "browser.drag", {}, async (args, s) => {
      const id = s.t.id;
      const steps = Math.max(2, Math.min(num(args.steps) ?? 10, 40));
      const modifiers = modMask(args.modifiers);

      const drag = async (a: Point, b: Point) => {
        const follow = await follower(d, id, "dragAny");
        let dragData: Record<string, unknown> | null = null;
        const off = cdp.listen((tid, method, params) => {
          if (tid === id && method === "Input.dragIntercepted")
            dragData = (params as { data?: Record<string, unknown> }).data ?? null;
        });
        const button = (type: string, p: Point, buttons: number) =>
          cdp.send(id, "Input.dispatchMouseEvent", {
            type,
            x: p.x,
            y: p.y,
            button: type === "mouseMoved" && !buttons ? "none" : "left",
            buttons,
            modifiers,
            ...(type === "mouseMoved" ? {} : { clickCount: 1 }),
          });
        await cdp.send(id, "Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
        try {
          await button("mouseMoved", a, 0);
          follow(a, true);
          await button("mousePressed", a, 1);
          let at = a;
          let mainErr: unknown;
          let failed = false;
          try {
            // Apps read pointer moves once a frame and start a drag only past a threshold held over time (charts,
            // canvases): a frame between moves, and a pause on the press and before the release.
            await sleep(60, s.signal);
            // Many measure from the move that starts the drag: a nudge first, or the object ends short by a whole step.
            const nudge = Math.min(1, NUDGE_PX / Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)));
            for (let i = 0; i <= steps; i++) {
              const t = nudge + ((1 - nudge) * i) / steps;
              at = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
              await button("mouseMoved", at, 1);
              follow(at, i === steps);
              await sleep(i === 0 ? 40 : 16, s.signal); // the first: let dragIntercepted arrive
            }
            await sleep(60, s.signal);
            for (const type of dragData ? ["dragEnter", "dragOver", "drop"] : [])
              await cdp.send(id, "Input.dispatchDragEvent", {
                type,
                ...b,
                data: dragData,
                modifiers,
              });
          } catch (e) {
            failed = true;
            mainErr = e;
          }
          // Also when the call is cut short: a button left down would turn the user's next move into a drag.
          // If the drag itself succeeded, propagate a failed release so it surfaces as `outcome_unknown`.
          try {
            await button("mouseReleased", at, 0);
          } catch (e) {
            if (!failed) throw e;
          }
          if (failed) throw mainErr;
        } finally {
          off();
          await cdp.send(id, "Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
        }
        return dragData ? "html5" : "pointer";
      };

      if (!isSpec(args.from))
        throw new ToolError("invalid", "from is required: {ref}, {name}, {selector} or {x, y}");
      let from: Point = hasTarget(args.from)
        ? await reach(s, "drag", args, args.from, { middle: true })
        : pointIn(args.from);
      if (!hasTarget(args.from)) await aim(s, "drag", args, from);
      let to: Point;
      if (isSpec(args.to))
        to = hasTarget(args.to)
          ? await ready(s, args.to, { exists: true, middle: true })
          : pointIn(args.to);
      else if (typeof args.dx === "number" || typeof args.dy === "number")
        to = { x: from.x + (num(args.dx) ?? 0), y: from.y + (num(args.dy) ?? 0) };
      else
        throw new ToolError("invalid", "pass to ({ref}, {name}, {selector} or {x, y}), or dx / dy");
      // Bringing the other end on the screen may have scrolled this one along.
      if (hasTarget(args.from))
        from = await ready(s, args.from, { middle: true, still: true, waitMs: 0 });
      let start: Spot | null = null;
      const res = await trusted<Record<string, unknown>>(s, 5000, () =>
        withCdpAction(
          s,
          "drag",
          async (commit) => {
            start = await spotAt(id, from).catch(() => null);
            s.signal.throwIfAborted();
            const select = start?.pane === true;
            commit();
            if (select) {
              await cdpMove(cdp, id, from.x, from.y);
              await cdpClick(cdp, id, from.x, from.y, "left", false);
              await sleep(SELECT_MS, s.signal);
              start = await spotAt(id, from).catch(() => null);
            }
            if (start?.tag === "canvas") start = null; // what it draws, and so what moved, cannot be seen from here
            return {
              dragged: true,
              mode: await withKeysHeld(cdp, id, modifiers, () => drag(from, to)),
              ...(select ? { selected_first: true } : {}),
              from: { x: Math.round(from.x), y: Math.round(from.y) },
              to: { x: Math.round(to.x), y: Math.round(to.y) },
            };
          },
          async () => {
            const r = await byScript<Record<string, unknown>>(
              s,
              "drag",
              { frameId: 0 },
              { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, steps },
            );
            return { ...r, mode: `${String(r.mode)} (synthetic)` };
          },
        ).catch((e) => {
          if (e instanceof CdpDialogOpen) return { dragged: true };
          throw e;
        }),
      );
      const after = await afterAction(s);
      // A drag that moved nothing should not read as a success.
      const moved = start && res.mode === "pointer" ? await movedSince(id, start) : null;
      return {
        ...res,
        ...(moved === false
          ? {
              source_moved: false,
              note: "Nothing under the start point moved. Fine for drawing or selecting; to move an object (a chart, a shape), click it first, then drag again.",
            }
          : {}),
        ...after,
      };
    }),

    "browser.upload": tabTool(d, "browser.upload", {}, async (args, s) => {
      const id = s.t.id;
      const files = Array.isArray(args.files) ? (args.files as Array<Record<string, unknown>>) : [];
      if (!files.length)
        throw new ToolError("invalid", "files is required: [{name, mime, data_b64}]");
      // The file input is often hidden behind a button: it only has to be there.
      const el = hasTarget(args) ? await ready(s, args, { exists: true }) : null;
      const at = el ?? pointIn(args, "x and y of a drop target");
      const frameId = el?.frameId ?? 0;
      await aim(s, "upload", args, at);
      const CHUNK = 600_000; // base64 characters per executeScript call (a multiple of 4)
      const parts = files.slice(0, 10).map((f) => ({
        id: crypto.randomUUID(),
        name: str(f.name) || "file",
        mime: str(f.mime) || "application/octet-stream",
      }));
      let res: Record<string, unknown>;
      try {
        for (const [n, part] of parts.entries()) {
          const b64 = files[n]!.data_b64;
          if (typeof b64 !== "string") throw new ToolError("invalid", "each file needs data_b64");
          const total = Math.max(1, Math.ceil(b64.length / CHUNK));
          for (let i = 0; i < total; i++) {
            const data_b64 = b64.slice(i * CHUNK, (i + 1) * CHUNK);
            await byScript(s, "put_file", { frameId }, { ...part, index: i, total, data_b64 });
          }
        }
        const point = el ? {} : { x: at.x, y: at.y };
        res = await byScript(s, "upload", { ref: el?.ref, frameId }, { ...point, files: parts });
      } catch (e) {
        // Or the page would keep the files in memory for as long as it lives.
        void agentCall(id, "drop_files", { files: parts }, frameId).catch(() => undefined);
        throw e;
      }
      return { ...res, ...(await afterAction(s)) };
    }),
  };
  return tools;
}

export type { ToolArgs };
