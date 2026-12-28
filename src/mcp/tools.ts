// The chrome_* MCP tools: routing to a paired browser and mapping to the extension's browser.* tools.
import {
  type Bridge,
  type ToolOutcome,
  MAX_TIMEOUT_S,
  ToolCallError,
  firefoxManifestPath,
  isRecord,
} from "./bridge";
import { BATCH_STEPS, MAX_BATCH } from "../shared/batch";
import { briefSteps } from "./steps";
import {
  type Asked,
  CONNECT_HINT,
  JUST_CONNECTED,
  type Route,
  Router,
  askedIn,
  findDevice,
  isTabId,
} from "./route";
import { type CallResult, type Content, type ToolDef, checkArgs } from "./mcp";
import type { DeviceStore, PairingCodes } from "./store";
import type { Step, Views } from "./views";
import { readUploads, uploadRoots } from "./upload";

const DEFAULT_TIMEOUT_MS = 60_000;
/** A browser that has connected and says nothing for this long is not going to. */
const LATE_MS = 60_000;
/** With more tabs open than this, an agent is reminded to close some. */
const MANY_TABS = 5;
type Args = Record<string, unknown>;

const text = (s: string, isError = false): CallResult => ({
  content: [{ type: "text", text: s }],
  ...(isError ? { isError: true } : {}),
});

/** Big text fields (snapshot, page text) are printed raw after the rest of the result as JSON; pictures come last. */
export function formatOutcome(tool: string, o: ToolOutcome, images: Content[] = []): CallResult {
  const res = formatText(tool, o);
  return images.length ? { ...res, content: [...res.content, ...images] } : res;
}

function formatText(tool: string, o: ToolOutcome): CallResult {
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
    // With snapshot: true, browser.snapshot's result is inside this one: print its outline raw, not JSON-escaped, and what
    // it says about the tab only once.
    const nested = rec.snapshot as Args | undefined;
    if (nested && typeof nested === "object" && typeof nested.snapshot === "string") {
      const { snapshot: outline, ...about } = nested;
      const news = Object.entries(about).filter(([k, v]) => v !== rec[k] && v !== false);
      const { snapshot: _, ...rest } = rec;
      const meta = news.length ? { snapshot: Object.fromEntries(news) } : {};
      return text(
        `${JSON.stringify({ ...rest, ...meta })}\n\n${outline as string}${o.truncated ? "\n\n[truncated]" : ""}`,
      );
    }
    for (const key of ["snapshot", "text"]) {
      if (typeof rec[key] === "string") {
        const { [key]: body, ...rest } = rec;
        const head = Object.keys(rest).length ? JSON.stringify(rest) + "\n\n" : "";
        return text(head + (body as string) + (o.truncated ? "\n\n[truncated]" : ""));
      }
    }
  }
  return text(JSON.stringify(r) + (o.truncated ? "\n\n[truncated]" : ""));
}

const pick = (args: Args, keys: string[]) => {
  const out: Args = {};
  for (const k of keys) if (args[k] !== undefined) out[k] = args[k];
  return out;
};

/** Arguments as chrome_act / chrome_snapshot / chrome_read take them → as the extension's browser.<kind> takes them; chrome_batch
 * steps go through the same mapping, so a step's args mean what they mean in those tools. */
const extArgs = (kind: string, a: Args): Args => {
  switch (kind) {
    case "drag": {
      const { ref, selector, name, role, near, x, y, ...rest } = a;
      return { ...rest, from: { ref, selector, name, role, near, x, y } };
    }
    case "screenshot": {
      const { fullPage, ...rest } = a;
      return { ...rest, ...(fullPage === true ? { full_page: true } : {}) };
    }
    case "snapshot":
      return { ...a, interactiveOnly: a.interactiveOnly !== false };
    case "find": {
      if (typeof a.query !== "string") return a;
      // Short literal words search the page text; a longer description asks the page agent to match elements.
      const { query, ...rest } = a;
      const q = query.trim();
      return { ...rest, ...(q.split(/\s+/).length > 3 ? { query: q } : { text: q }) };
    }
    case "select":
    case "form_input":
      return oneValue(a);
    case "fill": {
      if (Array.isArray(a.fields)) return { ...a, fields: a.fields.map(oneValue) };
      // One field, written the way the other kinds are.
      const { name, near, ref, selector, value, values, ...rest } = a;
      if (value === undefined && values === undefined) return a;
      return { ...rest, fields: [oneValue({ name, near, ref, selector, value, values })] };
    }
    default:
      return a;
  }
};

/** The tool that does what a batch step does, and so knows its arguments, when it is not chrome_act. */
const STEP_TOOL: Record<string, string> = {
  navigate: "chrome_navigate",
  snapshot: "chrome_snapshot",
  text: "chrome_read",
  find: "chrome_read",
  screenshot: "chrome_screenshot",
  wait: "chrome_wait",
  dialog: "chrome_dialog",
  mouse: "chrome_mouse",
  draw: "chrome_draw",
};

const REF = /^(f\d+:)?e\d+$/;

/** `action` for `kind`, and only the ref of where to drop. */
const actArgs = ({ action, ...args }: Args): Args => ({
  ...args,
  ...(action === undefined ? {} : args.kind === undefined ? { kind: action } : { action }),
  ...(typeof args.to === "string" && REF.test(args.to) ? { to: { ref: args.to } } : {}),
});

/** A step whose arguments are not in `args`, or that names the tool it is of and leaves the rest to `kind`. */
function stepOf(step: unknown): unknown {
  if (!isRecord(step) || !isRecord(step.args ?? {})) return step;
  const { tool, args, ...flat } = step;
  const name = String(tool ?? "").replace(/^(browser\.|chrome_)/, "");
  const given: Args = { ...flat, ...(args as Args | undefined) };
  // In the steps of other tools `action` is an argument.
  if (STEP_TOOL[name]) return { tool: name, args: given };
  if (name !== "" && name !== "act" && name !== "read") return { tool: name, args: actArgs(given) };
  const { kind = name === "read" ? "text" : "", ...rest } = actArgs(given);
  return { tool: kind, args: rest };
}

/** Two ways models write a step that mean the same as what the schema says: `kind` again, and a drag's `from`. */
function stepArgs(name: string, { kind, from, ...args }: Args): Args {
  return {
    ...args,
    ...(kind !== undefined && kind !== name ? { kind } : {}),
    ...(name === "drag" && from && typeof from === "object"
      ? from
      : from !== undefined
        ? { from }
        : {}),
  };
}

/** A list of `values` is the value: schemas that every client accepts give a property one type. */
const oneValue = (a: Args): Args => {
  if (!Array.isArray(a?.values)) return a;
  const { values, ...rest } = a;
  return { ...rest, value: values };
};

const inBrowser = {
  deviceId: {
    type: "string",
    description: "Paired browser id or label. Default: the default browser.",
  },
};
const withTab = {
  deviceId: {
    type: "string",
    description:
      "Paired browser id or label. Default: the one with your tab, else the default browser.",
  },
  tab: {
    type: "string",
    description:
      "Tab id (from chrome_open or chrome_tabs). Default: the tab you last opened or used.",
  },
};
const target = {
  ref: { type: "string", description: "Element ref from chrome_snapshot." },
  selector: { type: "string", description: "CSS selector." },
};
const TEXT = { type: "string" };
const NUMBER = { type: "number" };
const FLAG = { type: "boolean" };
const LIST = { type: "array", items: TEXT };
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
  views?: Views;
}

const errorOf = ({ ok, result }: Pick<ToolOutcome, "ok" | "result">): Args =>
  !ok && isRecord(result) && isRecord(result.error) ? result.error : {};
/** Whether nobody can tell what a call has done. */
const isLost = (o?: ToolOutcome) =>
  !o || /^(cancelled|timeout|disconnected|too_large)$/.test(String(errorOf(o).code));
const listOf = (list: unknown): Args[] => (Array.isArray(list) ? list.filter(isRecord) : []);
const numbersIn = (tabs: unknown): number[] =>
  listOf(tabs).flatMap(({ tab }) => (isTabId(tab) ? [Number(tab)] : []));

interface Visits {
  /** The tabs that a call has worked in, in that order. */
  worked: Step[];
  /** Those that were not there. */
  gone: number[];
  /** Those that Vixi has closed by itself. */
  expired: number[];
}

function visits(tool: string, p: Args, o: ToolOutcome): Visits {
  const r = isRecord(o.result) ? o.result : {};
  const at = (...tabs: unknown[]) => tabs.filter(isTabId).map(Number);
  const once = (tab: unknown) => at(tab).map((tab) => ({ tab, step: 0 }));
  const missing = (all: { tab: unknown; code: unknown }[]) => {
    const those = (code: string) => at(...all.flatMap((one) => (one.code === code ? one.tab : [])));
    return { gone: those("no_tab"), expired: those("tab_expired") };
  };
  const none = { worked: [], gone: [], expired: [] };
  if (!o.ok) return { ...none, ...missing([{ tab: p.tab, code: errorOf(o).code }]) };
  if (tool === "browser.tabs") return none;
  if (tool === "browser.close") return { ...none, gone: at(p.tab) };
  if (tool === "browser.open") return { ...none, worked: once(r.tab) };
  if (tool !== "browser.batch") return { ...none, worked: once(p.tab) };
  // Its steps may name tabs of their own, and each may fail.
  const tabs = listOf(p.steps).map(({ args }) => (isRecord(args) ? args.tab : undefined) ?? p.tab);
  const steps = listOf(r.results).map(({ ok, error }, step) => ({
    ...{ tab: tabs[step], step, ok, error },
  }));
  // The snapshot is one more, in the batch's own tab.
  if (isRecord(r.snapshot)) {
    const { error } = r.snapshot;
    steps.push({ tab: p.tab, step: tabs.length, ok: !error, error });
  }
  return {
    worked: steps.flatMap(({ tab, step, ok }) => (ok ? at(tab).map((tab) => ({ tab, step })) : [])),
    ...missing(
      steps.map((step) => ({ tab: step.tab, code: errorOf({ ok: false, result: step }).code })),
    ),
  };
}

export function chromeTools(env: ToolEnv): ToolDef[] {
  const { bridge, store, codes, distPath, views } = env;
  const router = new Router(bridge, store);

  /** There was no such tab. One that was closed only while the call worked in it says so: it must not go to another. */
  const isGone = (o: ToolOutcome) =>
    errorOf(o).code === "no_tab" && /^no tab \d+/i.test(String(errorOf(o).message));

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

  /** Routes and runs one browser.* tool with per-session default-tab isolation. */
  const call = async (
    tool: string,
    args: Args,
    signal: AbortSignal | undefined,
    extArgs: Args,
    opts: {
      timeoutMs?: number;
      /** false: the tool is not about a tab; "optional": it can do without one. */
      tabArg?: boolean | "optional";
      sessionId?: string;
      /** Where it goes, if that is known already. */
      to?: Route;
      /** The tab that it starts in, if not the one it is about. */
      startsIn?: number;
      /** Of several routes, the ones that were tried have to be told so, which only the outcome says. */
      mean?: (o?: ToolOutcome) => void;
    } = {},
  ): Promise<CallResult> => {
    const down = bridgeDown();
    if (down) return down;
    const asked = askedIn(args);
    const kind = tool === "browser.open" ? "open" : opts.tabArg === false ? "list" : "tab";
    const target = opts.to ?? (await router.route(asked, opts.sessionId, signal, kind));
    if ("error" in target) return text(target.error, true);
    const { deviceId, connection, isKnown } = target;
    const { tab: _, ...payload } = extArgs;
    const { sessionId } = opts;
    /** The session's tabs there, before the call. */
    const its = sessionId ? router.tabs(sessionId, deviceId) : undefined;
    const explicitTab = opts.tabArg !== false && asked.tab !== undefined;
    if (explicitTab) payload.tab = target.tabId;
    const isSameConnection = () => bridge.connection(deviceId) === connection;

    /** For the live preview, if the call works in a tab. */
    const isWork = tool === "browser.open" || (opts.tabArg !== false && tool !== "browser.close");
    const seen = views && sessionId && isWork ? { views, call: views.call(sessionId) } : undefined;

    /** Remembers which tabs the session has since `turn`. The numbers are from the run that the browser is in. */
    const record = (p: Args, o: ToolOutcome, turn: number) => {
      if (!sessionId) return;
      const its = router.tabs(sessionId, deviceId);
      const { worked, gone, expired } = visits(tool, p, o);
      const { tabs, new_tabs, results } = isRecord(o.result) ? o.result : ({} as Args);
      if (o.ok && tool === "browser.tabs") its.read(numbersIn(tabs), turn);
      for (const opened of [
        new_tabs,
        ...listOf(results).map(({ result }) => isRecord(result) && result.new_tabs),
      ])
        for (const tab of numbersIn(opened)) its.open(tab, turn);
      for (const { tab } of worked) {
        if (tool === "browser.open") its.open(tab, turn);
        its.use(tab, turn);
      }
      seen?.views.did(deviceId, worked, seen.call);
      // Last: a batch can have worked in a tab that is gone by its end.
      for (const tab of gone) its.forget(tab);
      for (const tab of expired) its.expire(tab);
    };
    /** Until the browser has said which tabs it has, nobody knows which run of it the numbers are from. */
    const recordLater = async (p: Args, o: ToolOutcome, turn: number) => {
      if (sessionId)
        for (const { tab } of visits(tool, p, o).worked)
          router.tabs(sessionId, deviceId).lose(tab, turn);
      const isReady = await bridge.waitForTabs(deviceId, undefined, LATE_MS);
      if (isReady && isSameConnection()) record(p, o, turn);
    };

    const run = async (p: Args): Promise<ToolOutcome> => {
      const ms = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const tab = isTabId(p.tab) ? Number(p.tab) : undefined;
      if (!isSameConnection()) throw new ToolCallError("disconnected", "The browser reconnected.");
      // Then nothing is sent, so nothing has been tried.
      if (signal?.aborted) throw new ToolCallError("cancelled", `${tool} was cancelled.`);
      const enter = (tab: number, step?: number) =>
        seen?.views.start(deviceId, tab, seen.call, step);
      const named = listOf(p.steps).map(({ args }) => isRecord(args) && args.tab);
      const all = [p.tab, ...named].filter(isTabId).map(Number);
      seen?.views.expect(deviceId, all, seen.call);
      const first = opts.startsIn ?? tab;
      if (first !== undefined) enter(first);
      let isSent = true;
      let o: ToolOutcome | undefined;
      if (!opts.mean) target.mean();
      try {
        o = await bridge.invoke(deviceId, tool, p, ms, signal, enter, sessionId);
        opts.mean?.(o);
        const turn = router.next();
        if (bridge.isReady(deviceId)) record(p, o, turn);
        else await Promise.race([recordLater(p, o, turn), bridge.waitForTabs(deviceId, signal)]);
        return o;
      } catch (e) {
        isSent = !(e instanceof ToolCallError && e.code === "offline");
        if (isSent) opts.mean?.();
        throw e;
      } finally {
        seen?.views.end(seen.call, isSent && isLost(o));
      }
    };

    // A new tab goes in the window of the session's last one.
    if (tool === "browser.open" && isKnown && its?.current !== undefined)
      payload.anchor_tab ??= its.current;

    // Without a tab it is the session's last one, or if that has gone already, the one before.
    const own = its && opts.tabArg !== false && !explicitTab ? its.own : [];
    // Not whichever tab the extension used last: it may be another agent's.
    if (its && opts.tabArg !== false && opts.tabArg !== "optional" && !explicitTab && !own.length)
      return text(
        "no_tab: no tab given, and this session has no current tab: open one with chrome_open, or pass `tab` (from chrome_tabs) to work in one that is open",
        true,
      );
    try {
      let o: ToolOutcome;
      do {
        const tab = own.shift();
        o = await run(tab === undefined ? payload : { ...payload, tab });
      } while (own.length && isGone(o));
      if (tool === "browser.open" && o.ok && its) {
        const { tabs = [] } = bridge.devices().find((d) => d.deviceId === deviceId) ?? {};
        // The list may not have the new one yet.
        const all = new Set([...tabs.map(({ tabId }) => tabId), its.current]);
        const open = its.own.filter((id) => all.has(id)).length;
        const hint = `You have ${open} tabs open. Close those you no longer need (chrome_close).`;
        if (open > MANY_TABS) o = { ...o, result: { ...(o.result as object), hint } };
      }
      const batch = o.result as { results?: unknown } | null;
      const images: Content[] = [];
      if (tool === "browser.batch" && o.ok && Array.isArray(batch?.results))
        o = {
          ...o,
          result: { ...batch, results: briefSteps(extArgs.steps as Args[], batch.results, images) },
        };
      return formatOutcome(tool, o, images);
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

  const tools: ToolDef[] = [
    {
      name: "chrome_status",
      title: "Browser status",
      description:
        "Shows whether the user's Chrome is connected: paired browsers (online or offline), the default one, and the tabs you opened. Call first.",
      inputSchema: schema({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async () => text(JSON.stringify(status())),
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
      run: async (args) => {
        const down = bridgeDown();
        if (down) return down;
        const { code, expiresAt } = codes.mint(args.setDefault === true);
        const link = `${bridge.origin}/pair?code=${code}`;
        return text(
          JSON.stringify({
            link,
            code,
            expiresAt: new Date(expiresAt).toISOString(),
            steps: [
              `Open ${link} in your browser. If the Vixi extension is installed it asks the user to confirm; done.`,
              `Chrome / Chromium: open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick ${distPath}, then reload the link.`,
              `Firefox / Zen: open about:debugging#/runtime/this-firefox, click "Load Temporary Add-on…" and pick ${firefoxManifestPath(distPath)} (gone after restart until signed), then reload the link.`,
              `Manual fallback: in the Vixi extension popup enter server ${bridge.origin} and code ${code}.`,
            ],
          }),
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
      run: async (args) => {
        const d = findDevice(bridge.devices(), String(args.deviceId ?? ""));
        if ("error" in d) return text(d.error, true);
        store.setDefault(d.deviceId);
        return text(`Default browser: ${d.label} (${d.deviceId}).`);
      },
    },
    {
      name: "chrome_tabs",
      title: "List tabs",
      description: "Lists the open tabs (id, title, URL, which is active, which you opened).",
      inputSchema: schema(inBrowser),
      annotations: READ,
      run: (args, signal, sessionId) =>
        call("browser.tabs", args, signal, {}, { tabArg: false, sessionId }),
    },
    {
      name: "chrome_open",
      title: "Open a tab",
      description:
        "Opens a URL in a background tab (in the red Vixi group), without switching the tab the user is looking at, and makes it your current tab. Returns its id as `tab`. snapshot:true also reads the page. foreground:true only when the user asks to see it.",
      inputSchema: schema({ ...inBrowser, url: TEXT, snapshot: FLAG, foreground: FLAG }, ["url"]),
      annotations: { ...ACT, destructiveHint: false },
      run: (args, signal, sessionId) =>
        call("browser.open", args, signal, pick(args, ["url", "snapshot", "foreground"]), {
          tabArg: false,
          sessionId,
        }),
    },
    {
      name: "chrome_close",
      title: "Close a tab",
      description:
        "Closes a tab. Close the tabs you opened when you are done. One that you only read closes by itself once you have not used it for a while.",
      inputSchema: schema(withTab, ["tab"]),
      annotations: ACT,
      run: (args, signal, sessionId) => call("browser.close", args, signal, {}, { sessionId }),
    },
    {
      name: "chrome_navigate",
      title: "Navigate",
      description:
        "Navigates a tab to a URL, or goes back, forward, or reloads. snapshot:true also reads the page.",
      inputSchema: schema({
        ...withTab,
        url: { type: "string" },
        action: { type: "string", enum: ["back", "forward", "reload"] },
        snapshot: FLAG,
      }),
      annotations: ACT,
      run: (args, signal, sessionId) => {
        if (!args.url && !args.action) return Promise.resolve(text("Pass url or action.", true));
        return call("browser.navigate", args, signal, pick(args, ["url", "action", "snapshot"]), {
          sessionId,
        });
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
      run: (args, signal, sessionId) =>
        call(
          "browser.snapshot",
          args,
          signal,
          extArgs("snapshot", pick(args, ["ref", "selector", "max_chars", "interactiveOnly"])),
          { sessionId },
        ),
    },
    {
      name: "chrome_read",
      title: "Read page content",
      description:
        "Reads content: text (the default: the page's readable text, main:true for just the article; paginate with offset), find (elements matching words, or a description like \"search box\"), dom (an element's html, text, attributes or box).",
      inputSchema: schema(
        {
          ...withTab,
          kind: { type: "string", enum: ["text", "find", "dom"] },
          ...target,
          main: { type: "boolean", description: "text: only the main content." },
          offset: { type: "number", description: "text / dom: start at this character." },
          max_chars: { type: "number" },
          query: {
            type: "string",
            description: "find: words to find, or a description of the element.",
          },
          mode: {
            type: "string",
            enum: ["outer_html", "inner_html", "inner_text", "attributes", "box"],
            description: "dom: what to return (default outer_html).",
          },
        },
        [],
      ),
      annotations: READ,
      run: (args, signal, sessionId) => {
        const kind = String(args.kind ?? "text");
        if (kind === "text")
          return call(
            "browser.text",
            args,
            signal,
            pick(args, ["ref", "selector", "main", "offset", "max_chars"]),
            { sessionId },
          );
        if (kind === "find") {
          if (typeof args.query !== "string" || !args.query.trim())
            return Promise.resolve(text("find needs query.", true));
          return call("browser.find", args, signal, extArgs("find", { query: args.query }), {
            sessionId,
          });
        }
        if (kind === "dom")
          return call(
            "browser.dom",
            args,
            signal,
            pick(args, ["ref", "selector", "mode", "offset", "max_chars"]),
            { sessionId },
          );
        return Promise.resolve(text("kind must be text, find or dom.", true));
      },
    },
    {
      name: "chrome_act",
      title: "Act on the page",
      description:
        "Acts on a tab: click, type, press (a key or chord), hover, select (an option), fill (a form), scroll, drag, upload (local files), form_input (set a value by script). Target by name, ref, selector, or viewport x/y. Waits a few seconds for the element to be ready. The answer says what came of it: checked, appeared (dialogs, messages), failed_requests.",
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
              "fill",
              "scroll",
              "drag",
              "upload",
              "form_input",
            ],
          },
          name: {
            type: "string",
            description: "The words on the element, its label or placeholder.",
          },
          near: {
            type: "string",
            description: "With name: words next to the right one, such as its table row.",
          },
          role: { type: "string", description: 'With name: e.g. "button", "link", "textbox".' },
          ...target,
          x: NUMBER,
          y: NUMBER,
          button: { type: "string", enum: ["left", "right", "middle"] },
          clicks: { type: "number", description: "click: 2 double, 3 triple." },
          modifiers: {
            type: "array",
            items: { type: "string", enum: ["shift", "ctrl", "alt", "cmd"] },
            description: "click, drag: keys held.",
          },
          text: { type: "string", description: "type: the text." },
          key: { type: "string", description: 'press: e.g. "Enter", "Meta+a".' },
          value: {
            type: "string",
            description: "select: option value. form_input: the value; true/false for a checkbox.",
          },
          label: { type: "string", description: "select: option text, instead of value." },
          fields: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: TEXT,
                near: TEXT,
                ref: TEXT,
                selector: TEXT,
                value: TEXT,
                values: LIST,
              },
              additionalProperties: false,
            },
            description:
              "fill: fields of any kind by label, each with value: text, true/false for a checkbox, an option's words for radios and lists.",
          },
          values: { ...LIST, description: "form_input, fill: several options." },
          direction: {
            type: "string",
            enum: ["up", "down", "left", "right", "top", "bottom"],
            description: "scroll.",
          },
          dx: { type: "number", description: "scroll / drag: horizontal pixels." },
          dy: { type: "number", description: "scroll / drag: vertical pixels." },
          to: {
            type: "object",
            properties: { name: TEXT, near: TEXT, ref: TEXT, selector: TEXT, x: NUMBER, y: NUMBER },
            additionalProperties: false,
            description: "drag: where to drop, or dx/dy.",
          },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "upload: absolute paths of local files (from the allowed upload folders).",
          },
          submit: { type: "boolean", description: "type: press Enter afterwards." },
          clear: {
            type: "boolean",
            description: "type: replace the field's text (default true); false appends.",
          },
          force: {
            type: "boolean",
            description: "Act even if the element looks covered or hidden.",
          },
          snapshot: { type: "boolean", description: "Return a snapshot afterwards." },
        },
        ["kind"],
      ),
      annotations: ACT,
      understand: actArgs,
      prepare: (args) => {
        if (args.kind !== "upload") return args;
        const { paths, ...rest } = args;
        return { ...rest, files: readUploads(Array.isArray(paths) ? paths : [], uploadRoots()) };
      },
      run: async (args, signal, sessionId) => {
        const kind = String(args.kind ?? "");
        const tool = `browser.${kind}`;
        const ext = extArgs(
          kind,
          pick(args, [
            "name",
            "near",
            "role",
            "ref",
            "selector",
            "x",
            "y",
            "button",
            "clicks",
            "modifiers",
            "text",
            "key",
            "value",
            "label",
            "values",
            "fields",
            "direction",
            "dx",
            "dy",
            "to",
            "force",
            "submit",
            "clear",
          ]),
        );
        if (kind === "upload") {
          // prepare() read the files in the client's own process; never read a path here, in the shared daemon.
          if (!Array.isArray(args.files) || !args.files.length)
            return text("upload needs paths: absolute paths of local files.", true);
          ext.files = args.files;
        } else if (args.snapshot === true) {
          const steps = [{ tool, args: ext }];
          return call(
            "browser.batch",
            args,
            signal,
            { steps, snapshot: true, interactiveOnly: true },
            { timeoutMs: toolTimeoutMs("chrome_batch", args), sessionId },
          );
        }
        return call(tool, args, signal, ext, { sessionId });
      },
    },
    {
      name: "chrome_batch",
      title: "Run several steps",
      description: `Runs up to ${MAX_BATCH} steps in one round trip, stopping at the first failure unless continueOnError; snapshot:true returns a fresh compact snapshot at the end. Steps wait for what they need, so no waits in between. Steps: ${[...BATCH_STEPS].join(", ")} (args as in chrome_act / chrome_wait / chrome_read / chrome_screenshot).`,
      inputSchema: schema(
        {
          ...withTab,
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                tool: { type: "string", enum: [...BATCH_STEPS] },
                args: {
                  type: "object",
                  properties: {
                    name: TEXT,
                    ref: TEXT,
                    selector: TEXT,
                    text: TEXT,
                  },
                  additionalProperties: true,
                },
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
      understand: (args) =>
        Array.isArray(args.steps) ? { ...args, steps: args.steps.map(stepOf) } : args,
      run: async (args, signal, sessionId) => {
        const steps = Array.isArray(args.steps) ? (args.steps as Args[]) : [];
        const names = steps.map((st) => String(st?.tool ?? ""));
        const bad = names.filter((n) => !BATCH_STEPS.has(n));
        if (!steps.length) return text("steps must be a non-empty array.", true);
        if (steps.length > MAX_BATCH) return text(`At most ${MAX_BATCH} steps per batch.`, true);
        if (bad.includes(""))
          return text(`Every step needs its tool, one of: ${[...BATCH_STEPS].join(", ")}`, true);
        if (bad.length)
          return text(
            `Not allowed in a batch: ${[...new Set(bad)].join(", ")}. Use its own chrome_* tool.`,
            true,
          );
        const given = steps.map((st, i) => stepArgs(names[i]!, (st.args ?? {}) as Args));
        for (const [i, name] of names.entries()) {
          const { inputSchema } = tools.find((t) => t.name === (STEP_TOOL[name] ?? "chrome_act"))!;
          // The name of the step is its kind.
          const { kind: _, ...properties } = inputSchema.properties as Args;
          const required = ((inputSchema.required ?? []) as string[]).filter((k) => k !== "kind");
          const problem = isRecord(steps[i]!.args ?? {})
            ? checkArgs({ ...inputSchema, properties, required }, given[i]!)
            : "args must be an object";
          if (problem) return text(`Step ${i + 1} (${name}): ${problem}`, true);
        }
        // All its steps are sent to one browser, so it has to be the one that each of them means.
        const outer = askedIn(args);
        const own = given.map(askedIn);
        const routes: Route[] = [];
        for (const step of outer.tab === undefined ? own : [...own, outer]) {
          const { tab = outer.tab, deviceId = outer.deviceId } = step;
          const its = await router.route({ tab, deviceId }, sessionId, signal);
          if ("error" in its) return text(its.error, true);
          routes.push(its);
        }
        // The batch is about the tab that it names, or else that of the steps which name none, or else the last one's.
        const other = own.findIndex(({ tab }) => tab === undefined);
        const to = (outer.tab === undefined && routes[other]) || routes.at(-1)!;
        if (routes.some(({ deviceId }) => deviceId !== to.deviceId))
          return text("The steps are for tabs in different browsers. Use a batch for each.", true);
        if (routes.some(({ connection }) => connection !== to.connection))
          return text(JUST_CONNECTED, true);
        // The steps that were tried are those with a result. A batch whose results are lost has none, and nobody can
        // tell. One that was refused has tried nothing but its own tab.
        const mean = (o?: ToolOutcome) => {
          const { results, snapshot } = isRecord(o?.result) ? o.result : ({} as Args);
          const tried = isLost(o) ? routes.length : listOf(results).length;
          for (const [i, route] of routes.entries())
            if (i < tried || (route === to && (!o?.ok || snapshot))) route.mean();
        };
        return call(
          "browser.batch",
          { ...args, tab: to.tabId },
          signal,
          {
            steps: steps.map((_, i) => {
              const { tab: _tab, deviceId: _device, ...rest } = extArgs(names[i]!, given[i]!);
              return {
                tool: `browser.${names[i]}`,
                args: { ...rest, ...(own[i]!.tab === undefined ? {} : { tab: routes[i]!.tabId }) },
              };
            }),
            ...pick(args, ["continueOnError", "snapshot"]),
            ...(args.snapshot === true ? { interactiveOnly: args.interactiveOnly !== false } : {}),
          },
          {
            timeoutMs: toolTimeoutMs("chrome_batch", args),
            sessionId,
            to,
            startsIn: own[0]?.tab === undefined ? to.tabId : routes[0]!.tabId,
            mean,
          },
        );
      },
    },
    {
      name: "chrome_wait",
      title: "Wait",
      description:
        "Waits until every condition given holds (text or a selector appears, a selector is gone, the URL contains a string, the network is idle); with none, until the page has loaded and has its data; or just waits ms.",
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
      run: (args, signal, sessionId) => {
        const { tab: _, deviceId: __, ...asked } = args;
        const onlyTime = Object.keys(asked).join() === "ms";
        return call(
          "browser.wait",
          args,
          signal,
          pick(args, [
            "text",
            "selector",
            "gone",
            "url_contains",
            "network_idle",
            "ms",
            "timeout_ms",
          ]),
          {
            timeoutMs: toolTimeoutMs("chrome_wait", args),
            tabArg: onlyTime ? "optional" : true,
            sessionId,
          },
        );
      },
    },
    {
      name: "chrome_screenshot",
      title: "Screenshot",
      description:
        "Takes a JPEG screenshot of the viewport (at most 1568 px wide), without Vixi's own indicator. Its pixels are viewport coordinates for x/y; if the result has a scale other than 1, divide by it. highRes:true for a full-resolution PNG. fullPage briefly resizes a page taller than the viewport. Prefer chrome_snapshot: it costs far fewer tokens. To see what an action did, end a chrome_batch with a screenshot step.",
      inputSchema: schema({
        ...withTab,
        fullPage: { type: "boolean" },
        highRes: { type: "boolean" },
        scale: {
          type: "number",
          description: "0.1 to 1: 0.5 shows a layout at a quarter of the tokens.",
        },
      }),
      annotations: READ,
      run: (args, signal, sessionId) =>
        call(
          "browser.screenshot",
          args,
          signal,
          extArgs("screenshot", pick(args, ["fullPage", "highRes", "scale"])),
          { sessionId },
        ),
    },
    {
      name: "chrome_devtools",
      title: "Console, network and errors",
      description:
        "Reads DevTools data for a tab: console (messages; level, contains), network (requests since the page loaded, one per line; url_contains, method, failed_only; or request_id, the number at the start of a line, for one with its details), errors (console errors and failed requests: HTTP 4xx/5xx or network failure). Secrets in headers and URLs are redacted.",
      inputSchema: schema(
        {
          ...withTab,
          kind: { type: "string", enum: ["console", "network", "errors"] },
          level: { type: "string", enum: ["error", "warn", "info", "log", "debug"] },
          contains: { type: "string", description: "console: only messages containing this." },
          url_contains: { type: "string", description: "network: only URLs containing this." },
          failed_only: { type: "boolean", description: "network: only failed requests." },
          method: { type: "string", description: "network: only this method, such as POST." },
          request_id: TEXT,
          body: { type: "boolean", description: "With request_id: the response's text." },
          headers: { type: "boolean", description: "With request_id." },
          since: {
            type: "number",
            description:
              "Only newer entries: last_id (console) or last_seq (network) of a previous call.",
          },
          limit: { type: "number" },
        },
        ["kind"],
      ),
      annotations: READ,
      run: (args, signal, sessionId) => {
        const kind = String(args.kind ?? "");
        if (!["console", "network", "errors"].includes(kind))
          return Promise.resolve(text("kind must be console, network or errors.", true));
        return call(
          `browser.${kind}`,
          args,
          signal,
          pick(args, [
            "level",
            "contains",
            "url_contains",
            "method",
            "failed_only",
            "request_id",
            "body",
            "headers",
            "since",
            "limit",
          ]),
          { sessionId },
        );
      },
    },
    {
      name: "chrome_evaluate",
      title: "Run JavaScript",
      description:
        "Runs a JavaScript expression in the page and returns its JSON value (await allowed). For reading what the other tools do not show; click and type with chrome_act, whose input is real and checked. The user can turn this off in the extension's options.",
      inputSchema: schema({ ...withTab, expression: { type: "string" } }, ["expression"]),
      annotations: ACT,
      run: (args, signal, sessionId) =>
        call("browser.evaluate", args, signal, pick(args, ["expression"]), { sessionId }),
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
      run: (args, signal, sessionId) =>
        call("browser.dialog", args, signal, pick(args, ["action", "text"]), { sessionId }),
    },
    {
      name: "chrome_mouse",
      title: "Low-level mouse",
      description:
        "Moves the mouse or presses / releases a button at viewport x/y. A button stays pressed until its up, so down, moves, up is a drag.",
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
      run: (args, signal, sessionId) =>
        call("browser.mouse", args, signal, pick(args, ["action", "x", "y", "button"]), {
          sessionId,
        }),
    },
    {
      name: "chrome_draw",
      title: "Draw",
      description:
        "Drags the mouse along a path (canvas, signatures, whiteboards): points for one stroke or strokes for several (at most 50), in viewport coordinates. durationMs is the time per stroke (default 400; a tight curve takes longer, to stay round).",
      inputSchema: schema({
        ...withTab,
        points: { type: "array", items: point },
        strokes: { type: "array", items: { type: "array", items: point } },
        smooth: { type: "boolean" },
        durationMs: { type: "number" },
      }),
      annotations: ACT,
      run: (args, signal, sessionId) =>
        call(
          "browser.draw",
          args,
          signal,
          pick(args, ["points", "strokes", "smooth", "durationMs"]),
          {
            timeoutMs: toolTimeoutMs("chrome_draw", args),
            sessionId,
          },
        ),
    },
    {
      name: "chrome_handoff",
      title: "Hand the tab to the user",
      description:
        "Hands the tab to the user for something only they should do (sign in, 2FA, a captcha, a payment) with a message, and waits until they click Continue or the timeout.",
      inputSchema: schema(
        {
          ...withTab,
          message: {
            type: "string",
            description:
              "What the user should do, in a few words. That they then click Continue is said for you.",
          },
          timeoutMs: { type: "number", description: "Default 300000." },
        },
        ["message"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: (args, signal, sessionId) =>
        call(
          "browser.handoff",
          args,
          signal,
          { message: args.message, timeoutMs: handoffMs(args) },
          { timeoutMs: toolTimeoutMs("chrome_handoff", args), sessionId },
        ),
    },
  ];
  return tools;
}

const point = {
  type: "object",
  properties: { x: { type: "number" }, y: { type: "number" } },
  required: ["x", "y"],
  additionalProperties: false,
};
