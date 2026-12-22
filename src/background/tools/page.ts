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

const TRANSIENT =
  /Frame with ID \d+ was removed|frame was removed|No frame with id|Execution context was destroyed|The page has been unloaded|back\/forward cache|Cannot access contents of the page.*document/i;

export type AgentFn =
  | "at"
  | "snapshot"
  | "text"
  | "resolve"
  | "focus"
  | "click"
  | "type"
  | "press"
  | "select"
  | "scroll"
  | "check"
  | "dom"
  | "hover"
  | "hover_info"
  | "find"
  | "form_input"
  | "drag"
  | "put_file"
  | "upload"
  | "frames"
  | "busy"
  | "activity"
  | "state"
  | "sections"
  | "scripted"
  | "top"
  | "focused"
  | "will_open"
  | "turn_list";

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
  if (sp && sp.frameId !== 0) return { frameId: sp.frameId, args: { ...args, ref: sp.ref } };
  const f = args.frame;
  if (typeof f === "string" && f && f !== "top") {
    const m = /^f?(\d+)$/.exec(f.trim());
    if (m) return { frameId: Number(m[1]), args };
  }
  if (typeof f === "number" && Number.isInteger(f)) return { frameId: f, args };
  return { frameId: 0, args };
}

async function exec(
  tabId: number,
  frameId: number,
  fn: AgentFn,
  argsJson: string,
): Promise<unknown> {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: "ISOLATED",
    func: (name: string, a: string, want: string, guard: string) => {
      if (new RegExp(guard, "i").test((location.host || location.origin).replace(/\.(?=:|$)/, "")))
        return { __blocked: true }; // policy.ts, checked inside the document
      const ag = (
        globalThis as unknown as { __vixiAgent?: Record<string, unknown> & { version?: string } }
      ).__vixiAgent;
      if (!ag || ag.version !== want || typeof ag[name] !== "function") return { __noagent: true };
      return (ag[name] as (x: string) => unknown)(a);
    },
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
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let r = await exec(tabId, frameId, fn, argsJson);
      if (r && typeof r === "object" && (r as { __blocked?: boolean }).__blocked)
        throw blockedError();
      if (r && typeof r === "object" && (r as { __noagent?: boolean }).__noagent) {
        await inject(tabId, frameId);
        r = await exec(tabId, frameId, fn, argsJson);
      }
      if (typeof r !== "string")
        throw new ToolError(
          "invalid",
          "the page agent did not answer (the page may still be loading)",
        );
      const v = JSON.parse(r) as T & { error?: { code: string; message: string } };
      if (v && typeof v === "object" && v.error) throw new ToolError(v.error.code, v.error.message);
      return v;
    } catch (e) {
      if (e instanceof ToolError) throw e;
      lastErr = e;
      const msg = (e as Error)?.message ?? String(e);
      if (!TRANSIENT.test(msg)) throw mapScriptingError(e);
      await new Promise((r) => setTimeout(r, 300)); // the page navigated mid-call: try again on the new document
    }
  }
  throw mapScriptingError(lastErr);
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
  const argsJson = JSON.stringify(args);
  const run = () =>
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "ISOLATED",
      func: (name: string, a: string, want: string, guard: string) => {
        if (
          new RegExp(guard, "i").test((location.host || location.origin).replace(/\.(?=:|$)/, ""))
        )
          return { __blocked: true }; // policy.ts, checked inside the document
        const ag = (
          globalThis as unknown as {
            __vixiAgent?: Record<string, unknown> & { version?: string };
          }
        ).__vixiAgent;
        if (!ag || ag.version !== want || typeof ag[name] !== "function")
          return { __noagent: true };
        return (ag[name] as (x: string) => unknown)(a);
      },
      args: [fn, argsJson, AGENT_VERSION, pageGuardPattern()],
    });
  let res = await run().catch((e) => {
    throw mapScriptingError(e);
  });
  if (
    res.some(
      (r) =>
        r.result && typeof r.result === "object" && (r.result as { __noagent?: boolean }).__noagent,
    )
  ) {
    await chrome.scripting
      .executeScript({ target: { tabId, allFrames: true }, world: "ISOLATED", files: [AGENT_FILE] })
      .catch(() => undefined);
    res = await run().catch((e) => {
      throw mapScriptingError(e);
    });
  }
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
