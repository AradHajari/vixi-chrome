// Bridge to the page agent (src/page/agent.js) through chrome.scripting, in the extension's isolated world.
// `frameId` 0 is the top frame; other frames are addressed by their chrome frame id (refs `f<frameId>:e12`).
import { ToolError } from "../dispatcher";
import { blockedError, pageGuardPattern } from "./policy";

export const AGENT_FILE = "page/agent.js";
/** Must equal VERSION in page/agent.js: a tab still running an older agent gets the new one injected. */
export const AGENT_VERSION = "19";

/** Chrome's error page (a mistyped or unreachable address): chrome-error:// documents and the scripting/CDP texts for them. */
export const PAGE_LOAD_FAILED_RE = /showing error page|chrome-error:\/\/|net::ERR_[A-Z_]+/i;

export function pageLoadFailed(): ToolError {
  return new ToolError(
    "page_load_failed",
    "The page didn't load (the address may be mistyped or the site is unreachable). Check the address and try again.",
  );
}

export function mapScriptingError(e: unknown): ToolError {
  const msg = (e as Error)?.message ?? String(e);
  if (PAGE_LOAD_FAILED_RE.test(msg)) return pageLoadFailed();
  if (/No tab with id/i.test(msg)) return new ToolError("no_tab", msg);
  if (
    /Cannot access|cannot be scripted|chrome:\/\/|extensions gallery|Missing host permission|chrome-extension:\/\//i.test(
      msg,
    )
  ) {
    return new ToolError(
      "restricted_url",
      `Chrome does not let extensions control this page (${msg})`,
    );
  }
  return new ToolError("invalid", msg);
}

const FRAME_GONE = /Frame with ID \d+ was removed|frame was removed|No frame with id/i;
const TRANSIENT =
  /Execution context was destroyed|The page has been unloaded|back\/forward cache|Cannot access contents of the page.*document/i;

export type AgentFn =
  | "at"
  | "aim"
  | "landed"
  | "reveal"
  | "snapshot"
  | "text"
  | "resolve"
  | "focus"
  | "click"
  | "type"
  | "press"
  | "scroll"
  | "check"
  | "dom"
  | "hover"
  | "hover_info"
  | "find"
  | "form_input"
  | "drag"
  | "put_file"
  | "drop_files"
  | "upload"
  | "frames"
  | "busy"
  | "activity"
  | "state"
  | "sections"
  | "blur"
  | "scripted"
  | "top"
  | "focused"
  | "will_open"
  | "list_open"
  | "holds"
  | "turn_list";

/** Not to be done a second time when the page goes away before it has answered. */
const ACTS: ReadonlySet<AgentFn> = new Set<AgentFn>([
  "click",
  "type",
  "press",
  "form_input",
  "drag",
  "upload",
]);

/** Splits `f3:e12` into {frameId: 3, ref: "e12"}; a plain ref is in the top frame. */
export function splitRef(ref: unknown): { frameId: number; ref: string } | null {
  if (typeof ref !== "string" || !ref) return null;
  const m = /^f(\d+):(.+)$/.exec(ref);
  return m ? { frameId: Number(m[1]), ref: m[2]! } : { frameId: 0, ref };
}

/** Frame for a call: from a prefixed ref, else an explicit `frame` ("f3", "3", "top"), else the top frame. */
export function frameOf(args: Record<string, unknown>): {
  frameId: number;
  args: Record<string, unknown>;
} {
  const sp = splitRef(args.ref);
  if (sp && sp.ref !== args.ref) return { frameId: sp.frameId, args: { ...args, ref: sp.ref } };
  const f = args.frame;
  if (typeof f === "string" && f && f !== "top") {
    const m = /^f?(\d+)$/.exec(f.trim());
    if (m) return { frameId: Number(m[1]), args };
  }
  if (typeof f === "number" && Number.isInteger(f)) return { frameId: f, args };
  return { frameId: 0, args };
}

const hasAgent = (version: string) =>
  (globalThis as unknown as { __vixiAgent?: { version?: string } }).__vixiAgent?.version ===
  version;

/** Runs one agent function in a frame. Chrome sends its source to the page, so it can use nothing from around it. */
const inPage = (name: string, args: string, version: string, guard: string): unknown => {
  // The policy, checked inside the document (policy.ts).
  if (new RegExp(guard, "i").test((location.host || location.origin).replace(/\.+(?=:|$)/, "")))
    return { __blocked: true };
  const agent = (
    globalThis as unknown as { __vixiAgent?: Record<string, unknown> & { version?: string } }
  ).__vixiAgent;
  if (!agent || agent.version !== version || typeof agent[name] !== "function")
    return { __noagent: true };
  return (agent[name] as (args: string) => unknown)(args);
};

async function exec(
  tabId: number,
  frameId: number,
  fn: AgentFn,
  argsJson: string,
): Promise<unknown> {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: "ISOLATED",
    func: inPage,
    args: [fn, argsJson, AGENT_VERSION, pageGuardPattern()],
  });
  return res?.result;
}

async function inject(tabId: number, frameId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: "ISOLATED",
    files: [AGENT_FILE],
  });
}

/** Calls `window.__vixiAgent.<fn>(args)` in one frame of the tab, injecting the agent when needed. */
export async function agentCall<T = Record<string, unknown>>(
  tabId: number,
  fn: AgentFn,
  args: Record<string, unknown> = {},
  frameId = 0,
): Promise<T> {
  const argsJson = JSON.stringify(args);
  for (let attempt = 0; ; attempt++) {
    const r = await ask(tabId, frameId, fn, argsJson);
    if (typeof r === "string") {
      const v = JSON.parse(r) as T & { error?: { code: string; message: string } };
      if (v && typeof v === "object" && v.error) throw new ToolError(v.error.code, v.error.message);
      return v;
    }
    // The page went to another address meanwhile: ask the new document, unless that would do something twice.
    if (ACTS.has(fn))
      throw new ToolError("invalid", "the page changed before it answered: look at it first");
    if (attempt === 2)
      throw new ToolError("page_busy", "the page does not answer (it may still be loading)");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** The agent's answer, or undefined when the document went away before it gave one. */
async function ask(tabId: number, frameId: number, fn: AgentFn, args: string): Promise<unknown> {
  type Refusal = { __blocked?: boolean; __noagent?: boolean } | null | undefined;
  try {
    let r = await exec(tabId, frameId, fn, args);
    if ((r as Refusal)?.__blocked) throw blockedError();
    if ((r as Refusal)?.__noagent) {
      await inject(tabId, frameId);
      r = await exec(tabId, frameId, fn, args);
      if ((r as Refusal)?.__blocked) throw blockedError();
    }
    return r;
  } catch (e) {
    if (e instanceof ToolError) throw e;
    const msg = (e as Error)?.message ?? String(e);
    if (frameId && FRAME_GONE.test(msg))
      throw new ToolError("no_element", `frame f${frameId} is gone: take a new snapshot`);
    if (FRAME_GONE.test(msg) || TRANSIENT.test(msg)) return undefined;
    throw mapScriptingError(e);
  }
}

/**
 * Runs one agent function in EVERY frame of the tab; returns each frame's parsed answer. Frames that fail are left out;
 * `failed` hears what they answered.
 */
export async function agentCallAll<T = Record<string, unknown>>(
  tabId: number,
  fn: AgentFn,
  args: Record<string, unknown> = {},
  failed?: (frameId: number, error: ToolError) => void,
): Promise<Array<{ frameId: number; result: T }>> {
  const everywhere = { target: { tabId, allFrames: true }, world: "ISOLATED" } as const;
  const failing = (e: unknown): never => {
    throw mapScriptingError(e);
  };
  // First the agent in every frame that lacks it: `frames` in one waits for the answers of the others.
  const ready = await chrome.scripting
    .executeScript({ ...everywhere, func: hasAgent, args: [AGENT_VERSION] })
    .catch(failing);
  const without = ready.filter((r) => !r.result).map((r) => r.frameId);
  if (without.length) {
    const files = [AGENT_FILE];
    await chrome.scripting
      .executeScript({ target: { tabId, frameIds: without }, world: "ISOLATED", files })
      // One of them went away, and Chrome then does none of them.
      .catch(() => chrome.scripting.executeScript({ ...everywhere, files }))
      .catch(() => undefined);
  }
  const res = await chrome.scripting
    .executeScript({
      ...everywhere,
      func: inPage,
      args: [fn, JSON.stringify(args), AGENT_VERSION, pageGuardPattern()],
    })
    .catch(failing);
  const out: Array<{ frameId: number; result: T }> = [];
  for (const r of res) {
    if (typeof r.result !== "string") continue;
    try {
      const v = JSON.parse(r.result) as T & { error?: { code: string; message: string } };
      if (!v || typeof v !== "object") continue;
      if (v.error) failed?.(r.frameId, new ToolError(v.error.code, v.error.message));
      else out.push({ frameId: r.frameId, result: v });
    } catch {
      /* skip */
    }
  }
  return out;
}
