// The chrome_* MCP tools: routing to a paired browser and mapping to the extension's browser.* tools.
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import {
  type Bridge,
  type DeviceView,
  type ToolOutcome,
  MAX_TIMEOUT_S,
  ToolCallError,
} from "./bridge";
import type { CallResult, ToolDef } from "./mcp";
import type { DeviceStore, PairingCodes } from "./store";

const DEFAULT_TIMEOUT_MS = 60_000;
const CONNECT_HINT =
  "No Chrome is connected. Call chrome_connect and give the user the pairing link it returns.";

type Args = Record<string, unknown>;
type Target = { deviceId: string; tabId?: number } | { error: string };

const findTab = (d: DeviceView, tab: string | number) => {
  if (typeof tab === "number") return d.tabs.find((t) => t.tabId === tab);
  const needle = tab.toLowerCase();
  return d.tabs.find(
    (t) =>
      String(t.tabId) === tab ||
      t.url.toLowerCase().includes(needle) ||
      t.title.toLowerCase().includes(needle),
  );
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

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
};

const pick = (args: Args, keys: string[]) => {
  const out: Args = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
};

const strOrNum = { anyOf: [{ type: "string" }, { type: "number" }] };
const common = {
  deviceId: {
    type: "string",
    description: "Paired browser id or label. Default: the default browser.",
  },
};
const withTab = {
  ...common,
  tab: {
    ...strOrNum,
    description:
      "Tab id from chrome_tabs, or text matching its URL or title. Default: the active tab.",
  },
};
const schema = (properties: Args, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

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
      else return text(`No open tab matches "${String(tab)}". chrome_tabs lists the tabs.`, true);
    }
    try {
      const o = await bridge.invoke(
        target.deviceId,
        tool,
        payload,
        opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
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
      pid: process.pid,
      ...(bridge.state.kind === "error" ? { message: bridge.state.message } : {}),
      port: bridge.port,
      url: bridge.origin,
      defaultDeviceId: def,
      devices: devices.map((d) => ({
        deviceId: d.deviceId,
        label: d.label,
        browser: d.browser,
        online: d.online,
        default: d.deviceId === def,
        pairedAt: d.pairedAt,
        ...(d.extensionVersion ? { extensionVersion: d.extensionVersion } : {}),
        ...(d.online ? { tabs: d.tabs } : {}),
      })),
      extensionPath: distPath,
      ...(bridge.state.kind !== "listening" || devices.some((d) => d.online)
        ? {}
        : { hint: CONNECT_HINT }),
    };
  };

  return [
    {
      name: "chrome_status",
      description:
        "Shows whether the user's Chrome is connected: the local bridge, paired browsers (online or offline), the default browser, open tabs, and the unpacked extension path. Call first.",
      inputSchema: schema({}),
      run: async () => text(JSON.stringify(status(), null, 2)),
    },
    {
      name: "chrome_connect",
      description:
        "Starts pairing the user's Chrome. Returns a one-click link to give the user (valid 10 minutes, one use), the code for manual entry, and how to install the extension if it is not installed yet. Then call chrome_status to see it connect.",
      inputSchema: schema({
        setDefault: { type: "boolean", description: "Make the newly paired browser the default." },
      }),
      run: async (args) => {
        const down = bridgeDown();
        if (down) return down;
        const { code, expiresAt } = codes.mint(args.setDefault === true);
        const link = `${bridge.origin}/pair?code=${code}`;
        return text(
          JSON.stringify(
            {
              link,
              code,
              server: bridge.origin,
              expiresAt: new Date(expiresAt).toISOString(),
              extensionPath: distPath,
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
      description: "Sets which paired browser the chrome_* tools use when deviceId is omitted.",
      inputSchema: schema(
        { deviceId: { type: "string", description: "Id or label from chrome_status." } },
        ["deviceId"],
      ),
      run: async (args) => {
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
      description:
        "Lists the open tabs (ids, titles, URLs, which is active) in the connected Chrome. Use chrome_close to close a tab.",
      inputSchema: schema(common),
      run: (args) => call("browser.tabs", args, {}, { tabArg: false }),
    },
    {
      name: "chrome_close",
      description: "Closes the specified tab. Get its id from chrome_tabs first.",
      inputSchema: schema(withTab, ["tab"]),
      run: (args) => call("browser.close", args, {}),
    },
    {
      name: "chrome_open",
      description:
        "Opens a URL in a background Vixi window so it never steals the user's screen. Set inCurrentWindow:true only when the user specifically asks for the tab in their active window. Returns the new tab id.",
      inputSchema: schema(
        { ...common, url: { type: "string" }, inCurrentWindow: { type: "boolean" } },
        ["url"],
      ),
      run: (args) =>
        call("browser.open", args, pick(args, ["url", "inCurrentWindow"]), { tabArg: false }),
    },
    {
      name: "chrome_navigate",
      description: "Navigates a tab to a URL, or goes back, forward, or reloads.",
      inputSchema: schema({
        ...withTab,
        url: { type: "string" },
        action: { type: "string", enum: ["back", "forward", "reload"] },
      }),
      run: (args) => {
        if (!args.url && !args.action) return Promise.resolve(text("Pass url or action.", true));
        return call("browser.navigate", args, pick(args, ["url", "action"]));
      },
    },
    {
      name: "chrome_snapshot",
      description:
        "Reads a tab as an accessibility snapshot with refs for chrome_act. Default interactiveOnly:true gives a compact list and saves tokens; pass false to read full page text. Prefer this or chrome_batch with snapshot:true over screenshots or one-by-one calls.",
      inputSchema: schema({
        ...withTab,
        interactiveOnly: {
          type: "boolean",
          description:
            "Default true (compact interactive elements, saves tokens); pass false to read full page text.",
        },
        max_chars: { type: "number" },
      }),
      run: (args) =>
        call("browser.snapshot", args, {
          ...pick(args, ["interactiveOnly", "max_chars"]),
          interactiveOnly: args.interactiveOnly !== false,
        }),
    },
    {
      name: "chrome_act",
      description:
        "Acts on a tab: click, type, press (key), hover, select (option), scroll, drag, upload (file), form_input (set a field's value). Target with ref from chrome_snapshot (preferred), a CSS selector, or x/y viewport coordinates.",
      inputSchema: schema(
        {
          ...withTab,
          kind: {
            type: "string",
            enum: [
              "click",
              "type",
              "press",
              "hover",
              "select",
              "scroll",
              "drag",
              "upload",
              "form_input",
            ],
          },
          ref: { type: "string" },
          selector: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          text: { type: "string", description: "type: the text to type." },
          key: { type: "string", description: 'press: a key or chord, e.g. "Enter", "Meta+a".' },
          value: {
            ...strOrNum,
            description: "select: option value; form_input: the value to set.",
          },
          dx: { type: "number", description: "scroll / drag: horizontal pixels." },
          dy: { type: "number", description: "scroll / drag: vertical pixels." },
          to: {
            type: "object",
            description: "drag: drop target as {ref}, {selector} or {x, y} (or use dx/dy).",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description:
              "upload: absolute paths of local files to put into the file input or drop zone.",
          },
          submit: { type: "boolean", description: "type: press Enter afterwards." },
          clear: { type: "boolean", description: "type: clear the field first." },
          force: { type: "boolean", description: "Act even if the element looks covered." },
        },
        ["kind"],
      ),
      run: async (args) => {
        const kind = String(args.kind ?? "");
        const tool = `browser.${kind}`;
        const ext = pick(args, [
          "ref",
          "selector",
          "x",
          "y",
          "text",
          "key",
          "value",
          "dx",
          "dy",
          "force",
          "submit",
          "clear",
        ]);
        if (kind === "drag") {
          const from =
            args.ref !== undefined
              ? { ref: args.ref }
              : args.selector !== undefined
                ? { selector: args.selector }
                : { x: args.x, y: args.y };
          return call(tool, args, { ...pick(args, ["dx", "dy", "to", "force"]), from });
        }
        if (kind === "upload") {
          if (!Array.isArray(args.paths) || !args.paths.length)
            return text("upload needs paths: absolute paths of local files.", true);
          try {
            ext.files = (args.paths as unknown[]).slice(0, 10).map((p) => {
              const path = String(p);
              return {
                name: basename(path),
                mime: MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
                data_b64: readFileSync(path).toString("base64"),
              };
            });
          } catch (e) {
            return text(`Could not read file: ${(e as Error).message}`, true);
          }
        }
        return call(tool, args, ext);
      },
    },
    {
      name: "chrome_batch",
      description:
        "Runs several browser steps in one round trip; use this for multi-step work and set snapshot:true to verify compactly in the same call (interactiveOnly defaults true). Tools are browser.* names (click, type, press, scroll, wait, navigate, snapshot, …). Stops at the first failure unless continueOnError.",
      inputSchema: schema(
        {
          ...withTab,
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: { tool: { type: "string" }, args: { type: "object" } },
              required: ["tool"],
            },
          },
          continueOnError: { type: "boolean" },
          snapshot: { type: "boolean", description: "Return a fresh snapshot after the steps." },
          interactiveOnly: {
            type: "boolean",
            description:
              "Snapshot defaults to interactive elements for compact output; pass false for full page text.",
          },
        },
        ["steps"],
      ),
      run: (args) =>
        call(
          "browser.batch",
          args,
          {
            ...pick(args, ["steps", "continueOnError", "snapshot", "interactiveOnly"]),
            ...(args.snapshot === true ? { interactiveOnly: args.interactiveOnly !== false } : {}),
          },
          {
            timeoutMs: toolTimeoutMs("chrome_batch", args),
          },
        ),
    },
    {
      name: "chrome_draw",
      description:
        "Draws with the mouse (canvas, signatures, whiteboards): one path of points or several strokes, in viewport coordinates.",
      inputSchema: schema({
        ...withTab,
        points: {
          type: "array",
          items: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } },
        },
        strokes: { type: "array", items: { type: "array", items: { type: "object" } } },
        smooth: { type: "boolean" },
        durationMs: { type: "number" },
      }),
      run: (args) =>
        call("browser.draw", args, pick(args, ["points", "strokes", "smooth", "durationMs"]), {
          timeoutMs: toolTimeoutMs("chrome_draw", args),
        }),
    },
    {
      name: "chrome_mouse",
      description: "Low-level mouse: move, down or up at viewport x/y.",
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
      run: (args) => call("browser.mouse", args, pick(args, ["action", "x", "y", "button"])),
    },
    {
      name: "chrome_screenshot",
      description:
        "Takes a compressed JPEG screenshot (default about 1280 px wide, quality 75). Use highRes:true for full-resolution PNG when pixel accuracy matters; prefer chrome_snapshot or chrome_batch snapshot:true to save vision tokens.",
      inputSchema: schema({
        ...withTab,
        fullPage: { type: "boolean" },
        highRes: {
          type: "boolean",
          description: "Full resolution PNG for delicate pixel accuracy.",
        },
      }),
      run: (args) =>
        call("browser.screenshot", args, {
          ...(args.fullPage === true ? { full_page: true } : {}),
          ...(args.highRes === true ? { highRes: true } : {}),
        }),
    },
    {
      name: "chrome_evaluate",
      description:
        "Runs a JavaScript expression in the page and returns its JSON value (await allowed).",
      inputSchema: schema({ ...withTab, expression: { type: "string" } }, ["expression"]),
      run: (args) => call("browser.evaluate", args, pick(args, ["expression"])),
    },
    {
      name: "chrome_wait",
      description:
        "Waits until text appears, a selector appears, a selector is gone, or the URL contains a string; or just waits ms.",
      inputSchema: schema({
        ...withTab,
        text: { type: "string" },
        selector: { type: "string" },
        gone: { type: "string", description: "A selector that must disappear." },
        url_contains: { type: "string" },
        ms: { type: "number" },
        timeout_ms: { type: "number", description: "Default 10000, max 120000." },
      }),
      run: (args) =>
        call(
          "browser.wait",
          args,
          pick(args, ["text", "selector", "gone", "url_contains", "ms", "timeout_ms"]),
          { timeoutMs: toolTimeoutMs("chrome_wait", args) },
        ),
    },
    {
      name: "chrome_dialog",
      description:
        "Accepts or dismisses an open alert/confirm/prompt dialog (text answers a prompt).",
      inputSchema: schema(
        {
          ...withTab,
          action: { type: "string", enum: ["accept", "dismiss"] },
          text: { type: "string" },
        },
        ["action"],
      ),
      run: (args) => call("browser.dialog", args, pick(args, ["action", "text"])),
    },
    {
      name: "chrome_handoff",
      description:
        "Hands the tab to the user (log in, solve a captcha, confirm a payment) with a message, and waits until they click Continue or the timeout.",
      inputSchema: schema(
        {
          ...withTab,
          message: { type: "string", description: "What the user should do." },
          timeoutMs: { type: "number", description: "Default 300000." },
        },
        ["message"],
      ),
      run: (args) =>
        call(
          "browser.handoff",
          args,
          { message: args.message, timeoutMs: handoffMs(args) },
          { timeoutMs: toolTimeoutMs("chrome_handoff", args) },
        ),
    },
  ];
}
