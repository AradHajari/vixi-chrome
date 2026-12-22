// browser.* tools beyond click / type: hover, element source (dom), find, console / errors / network (DevTools logs),
// dialogs, drag and drop and file upload.
import { type ToolArgs, ToolError, type ToolFn } from "../dispatcher";
import { CdpDialogOpen } from "./cdp";
import {
  type Scope,
  type ToolDeps,
  cdpClick,
  needsDebugger,
  num,
  str,
  tabTool,
  trusted,
  withCdp,
  withKeysHeld,
} from "./common";
import { aim, follower } from "./cursor";
import { toTopCoords } from "./frames";
import { modMask } from "./keymap";
import { agentCall, frameOf } from "./page";
import { clipWhole, redactBody } from "../../shared/redact";
import { sleep } from "./tabs";

type After = (tabId: number, s: Scope) => Promise<Record<string, unknown>>;

const TEXT_MIME =
  /^(text\/|application\/(json|xml|javascript|x-javascript|ld\+json|graphql|x-www-form-urlencoded)|image\/svg)|\+json|\+xml/i;

/** Characters of a response body shown to the model. */
const MAX_BODY = 64 * 1024;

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
  agentCall<Omit<Spot, "ref" | "pane">>(tabId, "resolve", { ref, scroll: false });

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

/** Viewport coordinates of an element or point (top-frame pixels, even for an element inside an iframe). */
async function pointFor(
  tabId: number,
  spec: unknown,
  what: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
  if (!spec || typeof spec !== "object")
    throw new ToolError("invalid", `${what} is required: {ref}, {selector} or {x, y}`);
  const sp = spec as Record<string, unknown>;
  if (sp.ref != null || sp.selector) {
    const { frameId, args: fa } = frameOf(sp);
    const r = await agentCall<{ x: number; y: number; width: number; height: number }>(
      tabId,
      "resolve",
      { ref: fa.ref, selector: fa.selector, scroll: true },
      frameId,
    );
    if (frameId) {
      const p = await toTopCoords(tabId, frameId, r.x, r.y);
      return { ...p, width: r.width, height: r.height };
    }
    return r;
  }
  if (typeof sp.x === "number" && typeof sp.y === "number")
    return { x: sp.x, y: sp.y, width: 0, height: 0 };
  throw new ToolError("invalid", `${what} needs a ref, a selector or x and y`);
}

/** How long an editor gets to select what was clicked. */
const SELECT_MS = 200;
/** Enough to get past the few pixels most pages ignore before they take a press for a drag. */
const NUDGE_PX = 5;

export function devtoolsTools(d: ToolDeps, afterAction: After): Record<string, ToolFn> {
  const { cdp } = d;

  const logsOf = async (tabId: number, tool: string) =>
    (await cdp.ensure(tabId)) ? cdp.log(tabId) : needsDebugger(cdp, tabId, tool);

  const tools: Record<string, ToolFn> = {
    "browser.hover": tabTool(d, "browser.hover", {}, async (args, s) => {
      const id = s.t.id;
      const hasTarget = args.ref != null || !!args.selector;
      if (!hasTarget && !(typeof args.x === "number" && typeof args.y === "number"))
        throw new ToolError("invalid", "pass ref, selector, or x and y");
      const ms = Math.max(0, Math.min(num(args.duration_ms) ?? 450, 5000));
      const { frameId, args: fa } = frameOf(args);
      let info: Record<string, unknown> = {};
      await trusted(d, id, 3600 + ms, async () => {
        await aim(d, id, "hover", args, {
          brief: !!s.ctx.batch,
          signal: s.signal,
        });
        return withCdp(
          cdp,
          id,
          async () => {
            const p = await pointFor(id, hasTarget ? args : { x: args.x, y: args.y }, "target");
            // A real pointer: move near, then onto the point (mouseenter/mouseover/:hover/tooltips all fire from trusted moves).
            await cdp.send(id, "Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: Math.max(0, p.x - 6),
              y: Math.max(0, p.y - 4),
              button: "none",
              buttons: 0,
            });
            await cdp.send(id, "Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x: p.x,
              y: p.y,
              button: "none",
              buttons: 0,
            });
            if (ms) await sleep(ms, s.signal);
            info = hasTarget
              ? await agentCall<Record<string, unknown>>(
                  id,
                  "hover_info",
                  { ref: fa.ref, selector: fa.selector },
                  frameId,
                )
              : await agentCall<Record<string, unknown>>(id, "hover", {
                  x: args.x,
                  y: args.y,
                  synthetic: false,
                });
            info = { ...info, x: p.x, y: p.y, trusted: true };
          },
          async () => {
            info = await agentCall<Record<string, unknown>>(
              id,
              "hover",
              { ref: fa.ref, selector: fa.selector, x: args.x, y: args.y },
              frameId,
            );
            if (ms) await sleep(ms, s.signal);
            info = { ...info, trusted: false };
          },
        );
      });
      return { hovered: true, ...info };
    }),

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
      return agentCall(
        s.t.id,
        "find",
        {
          text: args.text == null ? undefined : str(args.text),
          query: args.query == null ? undefined : str(args.query),
          case_sensitive: args.case_sensitive === true,
          limit: num(args.limit),
          select: args.select === true,
        },
        frameId,
      );
    }),

    "browser.form_input": tabTool(d, "browser.form_input", {}, async (args, s) => {
      if (args.value === undefined)
        throw new ToolError(
          "invalid",
          "value is required (text, number, true / false, or a list for a multi-select)",
        );
      if (args.ref == null && !args.selector)
        throw new ToolError(
          "invalid",
          "pass ref (from chrome_snapshot or chrome_read kind=find) or selector",
        );
      const { frameId, args: fa } = frameOf(args);
      await aim(
        d,
        s.t.id,
        typeof args.value === "string" || typeof args.value === "number" ? "type" : "click",
        args,
        { wait: false, brief: !!s.ctx.batch, signal: s.signal },
      );
      return agentCall(
        s.t.id,
        "form_input",
        { ref: fa.ref, selector: fa.selector, value: args.value },
        frameId,
      );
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
          const out: Record<string, unknown> = { request: { ...rec, startedMs: undefined } };
          if (args.body === true) {
            if (!rec.finished || rec.failed)
              out.body_note = "no body: the request has not finished or it failed";
            else if (rec.mime && !TEXT_MIME.test(rec.mime))
              out.body_note = `not shown: ${rec.mime} is not a text type`;
            else {
              try {
                const b = await cdp.send<{ body: string; base64Encoded: boolean }>(
                  s.t.id,
                  "Network.getResponseBody",
                  { requestId: rec.id.split("~")[0] },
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
          await cdp.send(id, "Page.handleJavaScriptDialog", {
            accept: action === "accept",
            ...(args.text != null ? { promptText: str(args.text) } : {}),
          });
        } catch (e) {
          if (/no dialog is showing/i.test((e as Error).message)) return none;
          throw e;
        }
        await sleep(250, s.signal);
        return {
          handled: true,
          action,
          ...(dlg ? { dialog: { type: dlg.type, message: dlg.message } } : {}),
          ...(await afterAction(id, s)),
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
          } finally {
            // Also when the call is cut short: a button left down would turn the user's next move into a drag.
            await button("mouseReleased", at, 0).catch(() => undefined);
          }
        } finally {
          off();
          await cdp.send(id, "Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
        }
        return dragData ? "html5" : "pointer";
      };

      let start: Spot | null = null;
      const res = await trusted<Record<string, unknown>>(d, id, 5000, async () => {
        await aim(d, id, "drag", args, {
          spec: args.from,
          brief: !!s.ctx.batch,
          signal: s.signal,
        });
        return withCdp(
          cdp,
          id,
          async () => {
            const from = await pointFor(id, args.from, "from");
            let to: Point;
            if (args.to) to = await pointFor(id, args.to, "to");
            else if (typeof args.dx === "number" || typeof args.dy === "number")
              to = { x: from.x + (num(args.dx) ?? 0), y: from.y + (num(args.dy) ?? 0) };
            else
              throw new ToolError("invalid", "pass to ({ref}, {selector} or {x, y}), or dx / dy");
            start = await spotAt(id, from).catch(() => null);
            const select = start?.pane === true;
            if (select) {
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
            const r = await agentCall<Record<string, unknown>>(id, "drag", {
              from: args.from,
              to: args.to,
              dx: args.dx,
              dy: args.dy,
              steps,
            });
            return { ...r, mode: `${String(r.mode)} (synthetic)` };
          },
        ).catch((e) => {
          if (e instanceof CdpDialogOpen) return { dragged: true };
          throw e;
        });
      });
      const after = await afterAction(id, s);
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
      const atPoint = typeof args.x === "number" && typeof args.y === "number";
      if (args.ref == null && !args.selector && !atPoint)
        throw new ToolError(
          "invalid",
          "pass ref or selector of the file input (or the drop zone), or x and y of a drop target",
        );
      const { frameId, args: fa } = frameOf(args);
      const ids: Array<{ id: string; name: string; mime: string }> = [];
      const CHUNK = 600_000; // base64 characters per executeScript call (a multiple of 4)
      for (const f of files.slice(0, 10)) {
        const b64 = str(f.data_b64);
        if (!b64) throw new ToolError("invalid", "each file needs data_b64");
        const fid = `u${Date.now().toString(36)}${ids.length}`;
        const total = Math.max(1, Math.ceil(b64.length / CHUNK));
        for (let i = 0; i < total; i++) {
          await agentCall(
            id,
            "put_file",
            {
              id: fid,
              name: str(f.name) || "file",
              mime: str(f.mime) || "application/octet-stream",
              index: i,
              total,
              data_b64: b64.slice(i * CHUNK, (i + 1) * CHUNK),
            },
            frameId,
          );
        }
        ids.push({
          id: fid,
          name: str(f.name) || "file",
          mime: str(f.mime) || "application/octet-stream",
        });
      }
      return agentCall(
        id,
        "upload",
        {
          ref: fa.ref,
          selector: fa.selector,
          x: atPoint ? args.x : undefined,
          y: atPoint ? args.y : undefined,
          files: ids,
        },
        frameId,
      );
    }),
  };
  return tools;
}

export type { ToolArgs };
