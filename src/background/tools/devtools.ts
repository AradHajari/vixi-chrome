// browser.* tools beyond click / type: hover, element source (dom), find, console / errors / network (DevTools logs),
// storage, dialogs, drag and drop, file upload, emulation, PDF and downloads.
import { type ToolArgs, ToolError, type ToolFn } from "../hnp";
import { CdpDialogOpen, type CdpManager } from "./cdp";
import {
  activateForMouseInput,
  type Scope,
  type ToolDeps,
  num,
  str,
  tabTool,
  trusted,
  withCdp,
} from "./common";
import { aim } from "./cursor";
import { toTopCoords } from "./frames";
import { agentCall, frameOf } from "./page";
import { userRegex } from "./logs";
import { sleep } from "./tabs";

type After = (tabId: number, s: Scope) => Promise<Record<string, unknown>>;

/** Tabs with an active emulation (reset when Vixi lets go of the tab). */
export const emulatedTabs = new Set<number>();

export async function resetEmulation(cdp: CdpManager, tabId: number): Promise<void> {
  if (!emulatedTabs.delete(tabId)) return;
  for (const [m, p] of [
    ["Emulation.clearDeviceMetricsOverride", {}],
    ["Emulation.setUserAgentOverride", { userAgent: "" }],
    ["Emulation.setEmulatedMedia", { media: "", features: [] }],
    ["Emulation.setTimezoneOverride", { timezoneId: "" }],
    ["Emulation.setLocaleOverride", { locale: "" }],
    ["Emulation.clearGeolocationOverride", {}],
    ["Emulation.setTouchEmulationEnabled", { enabled: false }],
    [
      "Network.emulateNetworkConditions",
      { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
    ],
  ] as Array<[string, Record<string, unknown>]>) {
    await cdp.send(tabId, m, p).catch(() => undefined);
  }
}

const PRESETS: Record<
  string,
  { width: number; height: number; dpr: number; mobile: boolean; ua?: string }
> = {
  "iphone-15": {
    width: 393,
    height: 852,
    dpr: 3,
    mobile: true,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  },
  "pixel-8": {
    width: 412,
    height: 915,
    dpr: 2.625,
    mobile: true,
    ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  },
  ipad: {
    width: 820,
    height: 1180,
    dpr: 2,
    mobile: true,
    ua: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  },
  laptop: { width: 1366, height: 768, dpr: 1, mobile: false },
  desktop: { width: 1920, height: 1080, dpr: 1, mobile: false },
};
const NETWORK_PRESETS: Record<string, { latency: number; down: number; up: number }> = {
  "slow-3g": { latency: 400, down: 50_000, up: 50_000 },
  "fast-3g": { latency: 150, down: 180_000, up: 84_000 },
  "4g": { latency: 40, down: 1_500_000, up: 750_000 },
};

const SECRET_JSON =
  /("(?:[A-Za-z_]*(?:token|secret|password|passwd|authorization|api[_-]?key|session|jwt)[A-Za-z_]*)"\s*:\s*)"[^"]{4,}"/gi;
const TEXT_MIME =
  /^(text\/|application\/(json|xml|javascript|x-javascript|ld\+json|graphql|x-www-form-urlencoded)|image\/svg)|\+json|\+xml/i;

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

export function devtoolsTools(d: ToolDeps, afterAction: After): Record<string, ToolFn> {
  const { cdp } = d;

  /** The CDP debugger must be attached for logs: make sure, or explain why not. */
  const needLogs = async (tabId: number) => {
    const ok = await cdp.ensure(tabId);
    if (!ok)
      throw new ToolError(
        "not_allowed",
        "Vixi cannot read this tab's console and network: another debugger (DevTools or another extension) is attached to it, or the debugger is unavailable. Close DevTools on that tab and try again.",
      );
    return cdp.log(tabId);
  };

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
        await aim(d, id, "hover", args, { signal: s.signal });
        return withCdp(
          cdp,
          id,
          async () => {
            await activateForMouseInput(id);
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
      return {
        hovered: true,
        ...info,
        hint: "Take a chrome_snapshot (or screenshot) now to see what appeared; popups lists menus and tooltips that opened.",
      };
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
          properties: args.properties,
          limit: num(args.limit),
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
        { signal: s.signal },
      );
      return agentCall(
        s.t.id,
        "form_input",
        { ref: fa.ref, selector: fa.selector, value: args.value },
        frameId,
      );
    }),

    "browser.storage": tabTool(d, "browser.storage", {}, async (args, s) => {
      const { frameId } = frameOf(args);
      return agentCall(
        s.t.id,
        "storage",
        { kind: str(args.kind) || "local", keys: args.keys, limit: num(args.limit) },
        frameId,
      );
    }),

    "browser.console": tabTool(
      d,
      "browser.console",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await needLogs(s.t.id);
        if (args.reload === true) {
          // Re-run page start-up with the logs attached from the beginning.
          log.clear("console");
          await chrome.tabs.reload(s.t.id);
          await sleep(num(args.wait_ms) ?? 2500, s.signal);
        }
        const q = log.consoleQuery({
          level: str(args.level) || undefined,
          since: num(args.since),
          limit: num(args.limit),
          contains: str(args.contains) || undefined,
          pattern: userRegex(args.pattern, "pattern"),
        });
        if (args.clear === true) log.clear("console");
        return {
          tab: String(s.t.id),
          ...q,
          note: `Entries logged since Vixi attached to this tab (${new Date(log.attachedAt || Date.now()).toISOString()}), plus what Chrome replays from before. Pass since=last_id next time for only newer entries; reload=true re-runs the page start-up with logging on.`,
        };
      },
    ),

    "browser.errors": tabTool(
      d,
      "browser.errors",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await needLogs(s.t.id);
        const lim = num(args.limit) ?? 50;
        const c = log.consoleQuery({ level: "error", limit: lim });
        const n = log.networkQuery({ failedOnly: true, limit: lim });
        return {
          tab: String(s.t.id),
          console_errors: c.entries,
          console_error_count: c.total,
          failed_requests: n.requests,
          failed_request_count: n.total,
          summary: `${c.total} console error(s) (including uncaught exceptions and policy violations) and ${n.total} failed request(s) (HTTP 4xx/5xx or network failure) since Vixi attached to this tab.`,
        };
      },
    ),

    "browser.network": tabTool(
      d,
      "browser.network",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await needLogs(s.t.id);
        if (args.clear === true && args.request_id == null) {
          log.clear("network");
          return { cleared: true };
        }
        if (args.reload === true) {
          log.clear("network");
          await chrome.tabs.reload(s.t.id);
          await sleep(num(args.wait_ms) ?? 3000, s.signal);
        }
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
                  const text = b.body.replace(SECRET_JSON, '$1"[redacted]"');
                  out.body = text.length > 64 * 1024 ? text.slice(0, 64 * 1024) : text;
                  if (text.length > 64 * 1024) out.body_truncated = true;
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
          urlPattern: userRegex(args.url_pattern, "url_pattern"),
          status: args.status != null ? str(args.status) : undefined,
          method: str(args.method) || undefined,
          type: str(args.type) || undefined,
          failedOnly: args.failed_only === true,
          since: num(args.since),
          limit: num(args.limit),
        });
        return {
          tab: String(s.t.id),
          ...q,
          note: "Requests of the current page load (Authorization, Cookie and token-like values are redacted). Pass request_id for headers and (body=true) a text response body.",
        };
      },
    ),

    "browser.dialog": tabTool(
      d,
      "browser.dialog",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const id = s.t.id;
        const log = cdp.log(id);
        const action = str(args.action) || "status";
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
        if (!log.dialog) return { handled: false, note: "no dialog is open on this tab" };
        const dlg = log.dialog;
        await cdp.send(id, "Page.handleJavaScriptDialog", {
          accept: action === "accept",
          ...(args.text != null ? { promptText: str(args.text) } : {}),
        });
        await sleep(250, s.signal);
        return {
          handled: true,
          action,
          dialog: { type: dlg.type, message: dlg.message },
          ...(await afterAction(id, s)),
        };
      },
    ),

    "browser.drag": tabTool(d, "browser.drag", {}, async (args, s) => {
      const id = s.t.id;
      const steps = Math.max(2, Math.min(num(args.steps) ?? 10, 40));
      const run = async () => {
        await activateForMouseInput(id);
        const a = await pointFor(id, args.from, "from");
        let b: { x: number; y: number };
        if (args.to) b = await pointFor(id, args.to, "to");
        else if (typeof args.dx === "number" || typeof args.dy === "number")
          b = { x: a.x + (num(args.dx) ?? 0), y: a.y + (num(args.dy) ?? 0) };
        else throw new ToolError("invalid", "pass to ({ref}, {selector} or {x, y}), or dx / dy");
        let dragData: Record<string, unknown> | null = null;
        const off = cdp.listen((tid, method, params) => {
          if (tid === id && method === "Input.dragIntercepted")
            dragData = (params as { data?: Record<string, unknown> }).data ?? null;
        });
        await cdp.send(id, "Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
        const mv = (x: number, y: number, down = true) =>
          cdp.send(id, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y,
            button: down ? "left" : "none",
            buttons: down ? 1 : 0,
          });
        try {
          await mv(a.x, a.y, false);
          await cdp.send(id, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: a.x,
            y: a.y,
            button: "left",
            buttons: 1,
            clickCount: 1,
          });
          for (let i = 1; i <= steps; i++) {
            await mv(a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps);
            if (i === 1) await sleep(40, s.signal); // let dragIntercepted arrive
          }
          if (dragData) {
            const ev = (type: string) =>
              cdp.send(id, "Input.dispatchDragEvent", { type, x: b.x, y: b.y, data: dragData });
            await ev("dragEnter");
            await ev("dragOver");
            await ev("drop");
          }
          await cdp.send(id, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: b.x,
            y: b.y,
            button: "left",
            buttons: 0,
            clickCount: 1,
          });
        } finally {
          off();
          await cdp.send(id, "Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
        }
        return {
          dragged: true,
          mode: dragData ? "html5" : "pointer",
          from: { x: Math.round(a.x), y: Math.round(a.y) },
          to: { x: Math.round(b.x), y: Math.round(b.y) },
        };
      };
      const res = await trusted(d, id, 5000, async () => {
        await aim(d, id, "drag", args, { spec: args.from, to: args.to, signal: s.signal });
        return withCdp(cdp, id, run, async () => {
          const r = await agentCall<Record<string, unknown>>(id, "drag", {
            from: args.from,
            to: args.to,
            dx: args.dx,
            dy: args.dy,
            steps,
          });
          return { ...r, mode: `${String(r.mode)} (synthetic)` };
        }).catch((e) => {
          if (e instanceof CdpDialogOpen) return { dragged: true };
          throw e;
        });
      });
      return { ...res, ...(await afterAction(id, s)) };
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

    "browser.emulate": tabTool(d, "browser.emulate", {}, async (args, s) => {
      const id = s.t.id;
      if (args.reset === true) {
        await resetEmulation(cdp, id);
        d.session.setNote(id, undefined);
        return { reset: true };
      }
      const preset = str(args.device).toLowerCase();
      const p = preset ? PRESETS[preset] : undefined;
      if (preset && !p)
        throw new ToolError(
          "invalid",
          `unknown device ${JSON.stringify(preset)} (try ${Object.keys(PRESETS).join(", ")})`,
        );
      const width = num(args.width) ?? p?.width;
      const height = num(args.height) ?? p?.height;
      const done: string[] = [];
      await withCdp(
        cdp,
        id,
        async () => {
          if (width && height) {
            const mobile = args.mobile === true || (args.mobile == null && !!p?.mobile);
            await cdp.send(id, "Emulation.setDeviceMetricsOverride", {
              width: Math.round(width),
              height: Math.round(height),
              deviceScaleFactor: num(args.dpr) ?? p?.dpr ?? 1,
              mobile,
            });
            if (mobile)
              await cdp.send(id, "Emulation.setTouchEmulationEnabled", {
                enabled: true,
                maxTouchPoints: 5,
              });
            done.push(`${Math.round(width)}x${Math.round(height)}${mobile ? " mobile" : ""}`);
          }
          const ua = str(args.user_agent) || p?.ua;
          if (ua) {
            await cdp.send(id, "Emulation.setUserAgentOverride", { userAgent: ua });
            done.push("user agent");
          }
          const scheme = str(args.color_scheme);
          if (scheme) {
            await cdp.send(id, "Emulation.setEmulatedMedia", {
              features: [
                { name: "prefers-color-scheme", value: scheme === "dark" ? "dark" : "light" },
              ],
            });
            done.push(`${scheme} mode`);
          }
          if (str(args.locale)) {
            await cdp.send(id, "Emulation.setLocaleOverride", { locale: str(args.locale) });
            done.push(`locale ${str(args.locale)}`);
          }
          if (str(args.timezone)) {
            await cdp.send(id, "Emulation.setTimezoneOverride", { timezoneId: str(args.timezone) });
            done.push(`timezone ${str(args.timezone)}`);
          }
          const g = args.geolocation as Record<string, unknown> | undefined;
          if (g && typeof g.latitude === "number" && typeof g.longitude === "number") {
            await cdp.send(id, "Emulation.setGeolocationOverride", {
              latitude: g.latitude,
              longitude: g.longitude,
              accuracy: num(g.accuracy) ?? 50,
            });
            done.push("location");
          }
          const net = str(args.network);
          if (net === "offline") {
            await cdp.send(id, "Network.emulateNetworkConditions", {
              offline: true,
              latency: 0,
              downloadThroughput: 0,
              uploadThroughput: 0,
            });
            done.push("offline");
          } else if (net && NETWORK_PRESETS[net]) {
            const n = NETWORK_PRESETS[net]!;
            await cdp.send(id, "Network.emulateNetworkConditions", {
              offline: false,
              latency: n.latency,
              downloadThroughput: n.down,
              uploadThroughput: n.up,
            });
            done.push(net);
          } else if (net)
            throw new ToolError("invalid", "network must be offline, slow-3g, fast-3g or 4g");
        },
        async () => {
          throw new ToolError(
            "not_allowed",
            "emulation needs Chrome's debugger on this tab (it is not available right now)",
          );
        },
      );
      if (!done.length)
        throw new ToolError(
          "invalid",
          "nothing to emulate: pass device, width + height, user_agent, color_scheme, locale, timezone, geolocation, network, or reset=true",
        );
      emulatedTabs.add(id);
      d.session.setNote(id, { key: "emulating", arg: preset || done.join(", ") });
      return {
        emulating: done,
        note: "Emulation lasts until you run the emulate step with reset=true (a chrome_batch step) or Vixi lets go of the tab.",
      };
    }),

    "browser.pdf": tabTool(d, "browser.pdf", {}, async (args, s) => {
      const id = s.t.id;
      await d.session.hide(id, true);
      try {
        const r = await withCdp(
          cdp,
          id,
          () =>
            cdp.send<{ data: string }>(id, "Page.printToPDF", {
              printBackground: args.background_graphics !== false,
              landscape: args.landscape === true,
              preferCSSPageSize: true,
            }),
          async () => {
            throw new ToolError(
              "not_allowed",
              "printing to PDF needs Chrome's debugger on this tab",
            );
          },
        );
        if (r.data.length > 8_000_000)
          throw new ToolError(
            "invalid",
            "the PDF is larger than 6 MB; try a smaller page or an element screenshot",
          );
        return {
          mime: "application/pdf",
          data: r.data,
          bytes: Math.floor((r.data.length * 3) / 4),
        };
      } finally {
        await d.session.hide(id, false);
      }
    }),

    "browser.downloads": tabTool(
      d,
      "browser.downloads",
      { noActivity: true, dialogOk: true },
      async (args, s) => {
        const log = await needLogs(s.t.id);
        const waitMs = Math.min(num(args.wait_ms) ?? 0, 30_000);
        const started = Date.now();
        while (
          waitMs &&
          Date.now() - started < waitMs &&
          ![...log.downloads.values()].some((x) => x.state === "completed")
        )
          await sleep(300, s.signal);
        const list = [...log.downloads.values()].map((x) => ({
          name: x.filename,
          url: x.url,
          state: x.state,
          bytes: x.totalBytes || x.receivedBytes,
          seconds_ago: Math.round((Date.now() - x.at) / 1000),
        }));
        return {
          downloads: list,
          count: list.length,
          note: "Downloads that started in this tab while Vixi was attached. The files are saved to the user's Downloads folder, not to your workspace.",
        };
      },
    ),
  };
  return tools;
}

export type { ToolArgs };
