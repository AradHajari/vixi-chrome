// The chrome_* MCP tools: routing to a paired browser and mapping to the extension's browser.* tools.
import {
  type Bridge,
  type DeviceView,
  type ToolOutcome,
  MAX_TIMEOUT_S,
  ToolCallError,
} from "./bridge";
import type { CallResult, ToolDef } from "./mcp";
import type { DeviceStore, PairingCodes } from "./store";
import { readUploads, uploadRoots } from "./upload";

const DEFAULT_TIMEOUT_MS = 60_000;
const CONNECT_HINT =
  "No Chrome is connected. Call chrome_connect and give the user the pairing link it returns.";

type Args = Record<string, unknown>;
type Target = { deviceId: string; tabId?: number } | { error: string };

/** A tab by id, or by text found in exactly one tab's URL or title (two matches could be the wrong tab, so neither wins). */
const findTab = (d: DeviceView, tab: string | number) => {
  const byId = d.tabs.find((t) => String(t.tabId) === String(tab));
  if (byId || /^\d+$/.test(String(tab))) return byId;
  const needle = String(tab).toLowerCase();
  const hits = d.tabs.filter(
    (t) => t.url.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle),
  );
  return hits.length === 1 ? hits[0] : undefined;
};

/**
 * Explicit deviceId (id or label) wins and is never swapped for another browser. Otherwise the default when online, else
 * the only online browser; a requested tab that browser lacks is looked for in the other online browsers.
 */
export function resolveTarget(input: {
  devices: DeviceView[];
  defaultDeviceId: string | null;
  deviceId?: string | undefined;
  tab?: string | number | undefined;
}): Target {
  const withTab = (d: DeviceView): Target => {
    const t = input.tab === undefined ? undefined : findTab(d, input.tab);
    return { deviceId: d.deviceId, ...(t ? { tabId: t.tabId } : {}) };
  };
  if (input.deviceId !== undefined) {
    const want = input.deviceId.toLowerCase();
    const d =
      input.devices.find((x) => x.deviceId === input.deviceId) ??
      input.devices.find((x) => x.label.toLowerCase() === want);
    if (!d)
      return { error: `No paired browser matches "${input.deviceId}". chrome_status lists them.` };
    if (!d.online)
      return {
        error: `${d.label} is offline. Ask the user to open that browser, or omit deviceId.`,
      };
    return withTab(d);
  }
  const online = input.devices.filter((d) => d.online);
  if (!online.length)
    return {
      error: input.devices.length
        ? "No paired browser is connected. Ask the user to open Chrome with the Vixi extension (or call chrome_connect to pair another)."
        : CONNECT_HINT,
    };
  const chosen =
    online.find((d) => d.deviceId === input.defaultDeviceId) ??
    (online.length === 1 ? online[0] : undefined);
  if (input.tab !== undefined && !(chosen && findTab(chosen, input.tab))) {
    const elsewhere = online.find((d) => findTab(d, input.tab!));
    if (elsewhere) return withTab(elsewhere);
  }
  if (!chosen)
    return {
      error: `Several browsers are connected (${online.map((d) => `${d.label} = ${d.deviceId}`).join(", ")}). Pass deviceId or call chrome_set_default.`,
    };
  return withTab(chosen);
}

const text = (s: string, isError = false): CallResult => ({
  content: [{ type: "text", text: s }],
  ...(isError ? { isError: true } : {}),
});

/** Big text fields (snapshot, page text) are printed raw after the rest of the result as JSON. */
export function formatOutcome(tool: string, o: ToolOutcome): CallResult {
  if (!o.ok) {
    const r = o.result as { error?: { code?: unknown; message?: unknown } } | null;
    const e = r?.error ?? (r as { code?: unknown; message?: unknown } | null);
    return text(
      `${String(e?.code ?? "tool_failed")}: ${String(e?.message ?? `${tool} failed.`)}`,
      true,
    );
  }
  const r = o.result;
  if (r && typeof r === "object" && !Array.isArray(r)) {
    const rec = r as Args;
    if (
      typeof rec.data === "string" &&
      typeof rec.mime === "string" &&
      rec.mime.startsWith("image/")
    ) {
      const { data, ...meta } = rec;
      return {
        content: [
          { type: "image", data, mimeType: rec.mime },
          { type: "text", text: JSON.stringify(meta) },
        ],
      };
    }
    // chrome_batch with snapshot:true nests browser.snapshot's result: print its outline raw, not JSON-escaped.
    const nested = rec.snapshot as Args | undefined;
    if (nested && typeof nested === "object" && typeof nested.snapshot === "string") {
      const { snapshot: _, ...rest } = rec;
      return text(`${JSON.stringify(rest)}\n\n${nested.snapshot}`);
    }
    for (const key of ["snapshot", "text"]) {
      if (typeof rec[key] === "string") {
        const { [key]: body, ...rest } = rec;
        const head = Object.keys(rest).length ? JSON.stringify(rest) + "\n\n" : "";
        return text(head + (body as string) + (o.truncated ? "\n\n[truncated]" : ""));
      }
    }
  }
  return text(JSON.stringify(r, null, 2) + (o.truncated ? "\n\n[truncated]" : ""));
}


const pick = (args: Args, keys: string[]) => {
  const out: Args = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
};

const common = {
  deviceId: { type: "string", description: "Paired browser id or label (default browser if omitted)." },
};
const withTab = {
  ...common,
  tab: {
    type: "string",
    description:
      "Tab id (from chrome_open or chrome_tabs). Default: the tab you last opened or used.",
  },
};
const target = {
  ref: { type: "string", description: "Element ref from chrome_snapshot (preferred)." },
  selector: { type: "string", description: "CSS selector." },
};
const schema = (properties: Args, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

/** MCP tool annotations: clients use them to decide what needs the user's approval. */
const READ = { readOnlyHint: true, openWorldHint: true } as const;
const ACT = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;
const LOCAL = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/** Steps chrome_batch runs. Anything with its own approval-worthy tool (evaluate, upload, close) is left out, so a client
 * that gates that tool cannot be bypassed through a batch. */
export const BATCH_STEPS = new Set([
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
]);

const handoffMs = (args: Args) =>
  typeof args.timeoutMs === "number" && args.timeoutMs > 0 ? args.timeoutMs : 300_000;

/** How long one chrome_* call may take in the extension (proxies add their own margin on top). */
export function toolTimeoutMs(name: string, args: Args): number {
  switch (name) {
    case "chrome_batch":
      return 180_000;
    case "chrome_draw":
      return 120_000;
    case "chrome_wait": {
      const timeout = typeof args.timeout_ms === "number" ? args.timeout_ms : 10_000;
      const ms = typeof args.ms === "number" ? args.ms : 0;
      return Math.min(Math.max(timeout, ms), 120_000) + 10_000;
    }
    case "chrome_handoff":
      return Math.min(MAX_TIMEOUT_S, Math.ceil(handoffMs(args) / 1000) + 5) * 1000;
    default:
      return DEFAULT_TIMEOUT_MS;
  }
}

export interface ToolEnv {
  bridge: Bridge;
  store: DeviceStore;
  codes: PairingCodes;
  distPath: string;
}

export function chromeTools(env: ToolEnv): ToolDef[] {
  const { bridge, store, codes, distPath } = env;
  const bridgeDown = (): CallResult | null =>
    bridge.state.kind === "listening"
      ? null
      : text(
          bridge.state.kind === "starting"
            ? "The Chrome bridge is not running; try again."
            : bridge.state.kind === "inuse"
              ? `Port ${bridge.state.port} is held by another program. Set VIXI_CHROME_PORT to a free port (the extension must then be re-paired).`
              : bridge.state.message,
          true,
        );

  /** Routes and runs one browser.* tool. `tabArg` false: the tool does not take a tab (open, dialog uses the active one). */
  const call = async (
    tool: string,
    args: Args,
    signal: AbortSignal | undefined,
    extArgs: Args,
    opts: { timeoutMs?: number; tabArg?: boolean } = {},
  ): Promise<CallResult> => {
    const down = bridgeDown();
    if (down) return down;
    const tab = args.tab as string | number | undefined;
    const target = resolveTarget({
      devices: bridge.devices(),
      defaultDeviceId: store.read().defaultDeviceId,
      deviceId: typeof args.deviceId === "string" && args.deviceId ? args.deviceId : undefined,
      tab: tab === "" || tab === null ? undefined : tab,
    });
    if ("error" in target) return text(target.error, true);
    const payload = { ...extArgs };
    if (opts.tabArg !== false && tab !== undefined && tab !== "") {
      if (target.tabId !== undefined) payload.tab = target.tabId;
      else if (typeof tab === "number" || /^\d+$/.test(String(tab))) payload.tab = tab;
      else return text(`No single open tab matches "${String(tab)}". Pass its id from chrome_tabs.`, true);
    }
    try {
      const o = await bridge.invoke(
        target.deviceId,
        tool,
        payload,
        opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal,
      );
      return formatOutcome(tool, o);
    } catch (e) {
      if (e instanceof ToolCallError) return text(`${e.code}: ${e.message}`, true);
      throw e;
    }
  };

  const status = () => {
    const devices = bridge.devices();
    const def = store.read().defaultDeviceId;
    return {
      bridge: bridge.state.kind === "listening" ? "owner" : bridge.state.kind,
      ...(bridge.state.kind === "error" ? { message: bridge.state.message } : {}),
      url: bridge.origin,
      devices: devices.map((d) => ({
        deviceId: d.deviceId,
        label: d.label,
        online: d.online,
        ...(d.deviceId === def ? { default: true } : {}),
        ...(d.extensionVersion ? { extensionVersion: d.extensionVersion } : {}),
        ...(d.online
          ? {
              tabCount: d.tabs.length,
              agentTabs: d.tabs
                .filter((t) => t.agent)
                .map((t) => ({ tab: String(t.tabId), title: t.title, url: t.url })),
            }
          : {}),
      })),
      ...(bridge.state.kind !== "listening" || devices.some((d) => d.online)
        ? {}
        : { hint: CONNECT_HINT, extensionPath: distPath }),
    };
  };

  return [
    {
      name: "chrome_status",
      title: "Browser status",
      description:
        "Shows whether the user's Chrome is connected: paired browsers (online or offline), the default one, and the tabs you opened. Call first.",
      inputSchema: schema({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => text(JSON.stringify(status(), null, 2)),
    },
    {
      name: "chrome_connect",
      title: "Pair a browser",
      description:
        "Starts pairing the user's Chrome. Returns a one-click link to give the user (valid 10 minutes, one use), the code for manual entry, and how to install the extension. Then call chrome_status to see it connect.",
      inputSchema: schema({
        setDefault: { type: "boolean", description: "Make the newly paired browser the default." },
      }),
      annotations: LOCAL,
      run: async (args, signal) => {
        const down = bridgeDown();
        if (down) return down;
        const { code, expiresAt } = codes.mint(args.setDefault === true);
        const link = `${bridge.origin}/pair?code=${code}`;
        return text(
          JSON.stringify(
            {
              link,
              code,
              expiresAt: new Date(expiresAt).toISOString(),
              steps: [
                `Open ${link} in Chrome. If the Vixi extension is installed it asks the user to confirm; done.`,
                `Not installed: open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick ${distPath}, then reload the link.`,
                `Manual fallback: in the Vixi extension popup enter server ${bridge.origin} and code ${code}.`,
              ],
            },
            null,
            2,
          ),
        );
      },
    },
    {
      name: "chrome_set_default",
      title: "Set default browser",
      description: "Sets which paired browser the chrome_* tools use when deviceId is omitted.",
      inputSchema: schema(
        { deviceId: { type: "string", description: "Id or label from chrome_status." } },
        ["deviceId"],
      ),
      annotations: { ...LOCAL, idempotentHint: true },
      run: async (args, signal) => {
        const want = String(args.deviceId ?? "");
        const d =
          bridge.devices().find((x) => x.deviceId === want) ??
          bridge.devices().find((x) => x.label.toLowerCase() === want.toLowerCase());
        if (!d) return text(`No paired browser matches "${want}".`, true);
        store.setDefault(d.deviceId);
        return text(`Default browser: ${d.label} (${d.deviceId}).`);
      },
    },
    {
      name: "chrome_tabs",
      title: "List tabs",
      description: "Lists the open tabs (id, title, URL, which is active, which you opened).",
      inputSchema: schema(common),
      annotations: READ,
      run: (args, signal) => call("browser.tabs", args, signal, {}, { tabArg: false }),
    },
    {
      name: "chrome_open",
      title: "Open a tab",
      description:
        "Opens a URL in a background tab of the user's window (in the red Vixi tab group), without switching the tab they are looking at, and makes it your current tab. Returns its id as `tab`. foreground:true only when the user asks to see it.",
      inputSchema: schema(
        { ...common, url: { type: "string" }, foreground: { type: "boolean" } },
        ["url"],
      ),
      annotations: ACT,
      run: (args, signal) =>
        call("browser.open", args, signal, pick(args, ["url", "foreground"]), { tabArg: false }),
    },
    {
      name: "chrome_close",
      title: "Close a tab",
      description: "Closes a tab. Close the tabs you opened when you are done.",
      inputSchema: schema(withTab, ["tab"]),
      annotations: ACT,
      run: (args, signal) => call("browser.close", args, signal, {}),
    },
    {
      name: "chrome_navigate",
      title: "Navigate",
      description: "Navigates a tab to a URL, or goes back, forward, or reloads.",
      inputSchema: schema({
        ...withTab,
        url: { type: "string" },
        action: { type: "string", enum: ["back", "forward", "reload"] },
      }),
      annotations: ACT,
      run: (args, signal) => {
        if (!args.url && !args.action) return Promise.resolve(text("Pass url or action.", true));
        return call("browser.navigate", args, signal, pick(args, ["url", "action"]));
      },
    },
    {
      name: "chrome_snapshot",
      title: "Read page structure",
      description:
        "Reads a tab as an outline with [ref=…] handles for chrome_act. Default lists only actionable elements (compact); interactiveOnly:false adds the page text. Scope with ref or selector to read one section.",
      inputSchema: schema({
        ...withTab,
        ...target,
        interactiveOnly: { type: "boolean", description: "Default true." },
        max_chars: { type: "number", description: "Default 20000." },
      }),
      annotations: READ,
      run: (args, signal) =>
        call("browser.snapshot", args, signal, {
          ...pick(args, ["ref", "selector", "max_chars"]),
          interactiveOnly: args.interactiveOnly !== false,
        }),
    },
    {
      name: "chrome_read",
      title: "Read page content",
      description:
        "Reads content: text (the page's readable text, main:true for just the article; paginate with offset), find (elements matching words, or a description like \"search box\"), dom (an element's html, text, attributes or box).",
      inputSchema: schema(
        {
          ...withTab,
          kind: { type: "string", enum: ["text", "find", "dom"] },
          ...target,
          main: { type: "boolean", description: "text: only the main content." },
          offset: { type: "number", description: "text / dom: start at this character." },
          max_chars: { type: "number" },
          query: { type: "string", description: "find: words to find, or a description of the element." },
          mode: {
            type: "string",
            enum: ["outer_html", "inner_html", "inner_text", "attributes", "box"],
            description: "dom: what to return (default outer_html).",
          },
        },
        ["kind"],
      ),
      annotations: READ,
      run: (args, signal) => {
        const kind = String(args.kind ?? "");
        if (kind === "text")
          return call("browser.text", args, signal, pick(args, ["ref", "selector", "main", "offset", "max_chars"]));
        if (kind === "find") {
          if (typeof args.query !== "string" || !args.query.trim())
            return Promise.resolve(text("find needs query.", true));
          // Short literal words search the page text; a longer description asks the page agent to match elements.
          const q = args.query.trim();
          return call("browser.find", args, signal, /\s/.test(q) && q.split(/\s+/).length > 3 ? { query: q } : { text: q });
        }
        if (kind === "dom")
          return call("browser.dom", args, signal, pick(args, ["ref", "selector", "mode", "offset", "max_chars"]));
        return Promise.resolve(text("kind must be text, find or dom.", true));
      },
    },
    {
      name: "chrome_act",
      title: "Act on the page",
      description:
        "Acts on a tab: click, type, press (a key or chord), hover, select (an option), scroll, drag, upload (local files), form_input (set a field's value directly). Target with ref (preferred), selector, or viewport x/y.",
      inputSchema: schema(
        {
          ...withTab,
          kind: {
            type: "string",
            enum: ["click", "type", "press", "hover", "select", "scroll", "drag", "upload", "form_input"],
          },
          ...target,
          x: { type: "number" },
          y: { type: "number" },
          text: { type: "string", description: "type: the text." },
          key: { type: "string", description: 'press: e.g. "Enter", "Meta+a".' },
          value: {
            anyOf: [
              { type: "string" },
              { type: "number" },
              { type: "boolean" },
              { type: "array", items: { type: "string" } },
            ],
            description: "select: option value. form_input: text, number, true/false (checkbox), or a list (multi-select).",
          },
          dx: { type: "number", description: "scroll / drag: horizontal pixels." },
          dy: { type: "number", description: "scroll / drag: vertical pixels." },
          to: {
            type: "object",
            properties: { ...target, x: { type: "number" }, y: { type: "number" } },
            additionalProperties: false,
            description: "drag: where to drop (or use dx/dy).",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "upload: absolute paths of local files (from the allowed upload folders).",
          },
          submit: { type: "boolean", description: "type: press Enter afterwards." },
          clear: { type: "boolean", description: "type: replace the field's text (default true); false appends." },
          force: { type: "boolean", description: "Act even if the element looks covered." },
        },
        ["kind"],
      ),
      annotations: ACT,
      prepare: (args) => {
        if (args.kind !== "upload") return args;
        const { paths, ...rest } = args;
        return { ...rest, files: readUploads(Array.isArray(paths) ? paths : [], uploadRoots()) };
      },
      run: async (args, signal) => {
        const kind = String(args.kind ?? "");
        const tool = `browser.${kind}`;
        const ext = pick(args, ["ref", "selector", "x", "y", "text", "key", "value", "dx", "dy", "force", "submit", "clear"]);
        if (kind === "drag") {
          const from =
            args.ref !== undefined
              ? { ref: args.ref }
              : args.selector !== undefined
                ? { selector: args.selector }
                : { x: args.x, y: args.y };
          return call(tool, args, signal, { ...pick(args, ["dx", "dy", "to"]), from });
        }
        if (kind === "upload") {
          // prepare() read the files in the client's own process; never read a path here, in the shared daemon.
          if (!Array.isArray(args.files) || !args.files.length)
            return text("upload needs paths: absolute paths of local files.", true);
          ext.files = args.files;
        }
        return call(tool, args, signal, ext);
      },
    },
    {
      name: "chrome_batch",
      title: "Run several steps",
      description: `Runs several steps in one round trip, stopping at the first failure unless continueOnError; snapshot:true returns a fresh compact snapshot at the end. Steps: ${[...BATCH_STEPS].join(", ")} (args as in chrome_act / chrome_wait / chrome_read).`,
      inputSchema: schema(
        {
          ...withTab,
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                tool: { type: "string", enum: [...BATCH_STEPS] },
                args: { type: "object", additionalProperties: true },
              },
              required: ["tool"],
              additionalProperties: false,
            },
          },
          continueOnError: { type: "boolean" },
          snapshot: { type: "boolean", description: "Return a snapshot after the steps." },
          interactiveOnly: { type: "boolean", description: "For that snapshot (default true)." },
        },
        ["steps"],
      ),
      annotations: ACT,
      run: (args, signal) => {
        const steps = Array.isArray(args.steps) ? (args.steps as Args[]) : [];
        const names = steps.map((st) => String(st?.tool ?? "").replace(/^browser\./, ""));
        const bad = names.filter((n) => !BATCH_STEPS.has(n));
        if (!steps.length) return Promise.resolve(text("steps must be a non-empty array.", true));
        if (bad.length)
          return Promise.resolve(
            text(`Not allowed in a batch: ${[...new Set(bad)].join(", ")}. Use its own chrome_* tool.`, true),
          );
        return call("browser.batch", args, signal,
          {
            steps: steps.map((st, i) => ({ tool: `browser.${names[i]}`, args: st.args ?? {} })),
            ...pick(args, ["continueOnError", "snapshot"]),
            ...(args.snapshot === true ? { interactiveOnly: args.interactiveOnly !== false } : {}),
          },
          { timeoutMs: toolTimeoutMs("chrome_batch", args) },
        );
      },
    },
    {
      name: "chrome_wait",
      title: "Wait",
      description:
        "Waits until text or a selector appears, a selector is gone, the URL contains a string, or the network is idle; or just waits ms.",
      inputSchema: schema({
        ...withTab,
        text: { type: "string" },
        selector: { type: "string" },
        gone: { type: "string", description: "A selector that must disappear." },
        url_contains: { type: "string" },
        network_idle: { type: "boolean" },
        ms: { type: "number" },
        timeout_ms: { type: "number", description: "Default 10000, max 120000." },
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: (args, signal) =>
        call("browser.wait", args, signal,
          pick(args, ["text", "selector", "gone", "url_contains", "network_idle", "ms", "timeout_ms"]),
          { timeoutMs: toolTimeoutMs("chrome_wait", args) },
        ),
    },
    {
      name: "chrome_screenshot",
      title: "Screenshot",
      description:
        "Takes a JPEG screenshot (about 1280 px wide; its pixels are viewport coordinates), without Vixi's own indicator; highRes:true for a full-resolution PNG. Prefer chrome_snapshot: it costs far fewer tokens.",
      inputSchema: schema({
        ...withTab,
        fullPage: { type: "boolean" },
        highRes: { type: "boolean" },
      }),
      annotations: READ,
      run: (args, signal) =>
        call("browser.screenshot", args, signal, {
          ...(args.fullPage === true ? { full_page: true } : {}),
          ...(args.highRes === true ? { highRes: true } : {}),
        }),
    },
    {
      name: "chrome_devtools",
      title: "Console, network and errors",
      description:
        "Reads DevTools data for a tab: console (messages; level, contains), network (requests; url_contains, failed_only, or request_id with body:true for one response), errors (console errors and failed requests together). Secrets in headers and URLs are redacted.",
      inputSchema: schema(
        {
          ...withTab,
          kind: { type: "string", enum: ["console", "network", "errors"] },
          level: { type: "string", enum: ["error", "warning", "info", "log", "debug"] },
          contains: { type: "string", description: "console: only messages containing this." },
          url_contains: { type: "string", description: "network: only URLs containing this." },
          failed_only: { type: "boolean", description: "network: only failed requests." },
          request_id: { type: "string", description: "network: one request's details." },
          body: { type: "boolean", description: "network with request_id: include the text body." },
          since: { type: "number", description: "Only entries after this id (from last_id)." },
          limit: { type: "number" },
        },
        ["kind"],
      ),
      annotations: READ,
      run: (args, signal) => {
        const kind = String(args.kind ?? "");
        if (!["console", "network", "errors"].includes(kind))
          return Promise.resolve(text("kind must be console, network or errors.", true));
        return call(`browser.${kind}`, args, signal,
          pick(args, ["level", "contains", "url_contains", "failed_only", "request_id", "body", "since", "limit"]),
        );
      },
    },
    {
      name: "chrome_evaluate",
      title: "Run JavaScript",
      description:
        "Runs a JavaScript expression in the page and returns its JSON value (await allowed). The user can turn this off in the extension's options.",
      inputSchema: schema({ ...withTab, expression: { type: "string" } }, ["expression"]),
      annotations: ACT,
      run: (args, signal) => call("browser.evaluate", args, signal, pick(args, ["expression"])),
    },
    {
      name: "chrome_dialog",
      title: "Answer a dialog",
      description: "Accepts or dismisses an open alert / confirm / prompt (text answers a prompt).",
      inputSchema: schema(
        {
          ...withTab,
          action: { type: "string", enum: ["accept", "dismiss"] },
          text: { type: "string" },
        },
        ["action"],
      ),
      annotations: ACT,
      run: (args, signal) => call("browser.dialog", args, signal, pick(args, ["action", "text"])),
    },
    {
      name: "chrome_mouse",
      title: "Low-level mouse",
      description: "Moves the mouse or presses / releases a button at viewport x/y.",
      inputSchema: schema(
        {
          ...withTab,
          action: { type: "string", enum: ["move", "down", "up"] },
          x: { type: "number" },
          y: { type: "number" },
          button: { type: "string", enum: ["left", "right", "middle"] },
        },
        ["action", "x", "y"],
      ),
      annotations: ACT,
      run: (args, signal) => call("browser.mouse", args, signal, pick(args, ["action", "x", "y", "button"])),
    },
    {
      name: "chrome_draw",
      title: "Draw",
      description:
        "Drags the mouse along a path (canvas, signatures, whiteboards): points for one stroke or strokes for several (at most 50), in viewport coordinates. durationMs is the time per stroke (default 400).",
      inputSchema: schema({
        ...withTab,
        points: { type: "array", items: point },
        strokes: { type: "array", items: { type: "array", items: point } },
        smooth: { type: "boolean" },
        durationMs: { type: "number" },
      }),
      annotations: ACT,
      run: (args, signal) =>
        call("browser.draw", args, signal, pick(args, ["points", "strokes", "smooth", "durationMs"]), {
          timeoutMs: toolTimeoutMs("chrome_draw", args),
        }),
    },
    {
      name: "chrome_handoff",
      title: "Hand the tab to the user",
      description:
        "Hands the tab to the user for something only they should do (sign in, 2FA, a captcha, a payment) with a message, and waits until they click Continue or the timeout.",
      inputSchema: schema(
        {
          ...withTab,
          message: { type: "string", description: "What the user should do." },
          timeoutMs: { type: "number", description: "Default 300000." },
        },
        ["message"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (args, signal) =>
        call("browser.handoff", args, signal,
          { message: args.message, timeoutMs: handoffMs(args) },
          { timeoutMs: toolTimeoutMs("chrome_handoff", args) },
        ),
    },
  ];
}

const point = {
  type: "object",
  properties: { x: { type: "number" }, y: { type: "number" } },
  required: ["x", "y"],
  additionalProperties: false,
};
