// Runs the server's requests (JSON-RPC 2.0, docs/PROTOCOL.md) against the extension's tools, one run per call id.

export class ToolError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ToolContext {
  callId: string;
  tool: string;
  signal: AbortSignal;
  /** Which agent session calls. An older server does not say. */
  session?: string;
  /**
   * Set for a step of browser.batch. `more`: another step follows, which waits for what it needs. `since`: a step has acted
   * since the page was last read, and this is the newest request the page had made before that (settle.ts). `actedAt`: when,
   * unless that step has itself waited for the page: it says so by setting `settled`.
   */
  batch?: { more: boolean; since?: number; actedAt?: number; settled?: boolean };
  /** A step after the first one starts in this tab. */
  enter?: (tab: number, step: number) => void;
}

export type ToolArgs = Record<string, unknown>;
export type ToolFn = (args: ToolArgs, ctx: ToolContext) => Promise<unknown>;

export interface InvokeResult {
  call_id: string;
  ok: boolean;
  result: unknown;
  truncated: boolean;
}

export interface Activity {
  phase: "start" | "end";
  callId: string;
  tool: string;
  args: ToolArgs;
  ok?: boolean;
  code?: string;
}

export interface DispatcherOptions {
  tools: Record<string, ToolFn>;
  isPaused?: () => boolean | Promise<boolean>;
  onActivity?: (a: Activity) => void;
  onEnter?: (callId: string, tab: number, step: number) => void;
  defaultTimeoutS?: number;
  maxTimeoutS?: number;
}

/** The live preview looks many times a minute. That is no activity of the agent's, and nothing to answer twice. */
const QUIET = new Set(["browser.look"]);

const CANCELLED = new ToolError("cancelled", "the call was cancelled");

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL = -32603;

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;

/** How long a finished call's result is remembered, and how many (a repeated call_id gets the same result). */
export const RESULT_TTL_MS = 120_000;
export const RESULT_MAX = 32;

export class Dispatcher {
  readonly running = new Map<string, AbortController>();
  private runningTool = new Map<string, string>();
  private inflight = new Map<string, Promise<InvokeResult>>();
  private finished = new Map<string, { at: number; out: InvokeResult }>();
  /** Of calls that the server has cancelled: it waits for them no longer, and they would hold up the other answers. */
  private unwanted = new WeakSet<object>();
  constructor(private o: DispatcherOptions) {}

  /** Cancels running calls (all, or those whose tool name matches). Returns how many were cancelled. */
  cancelRunning(reason: string, match?: (tool: string) => boolean): number {
    let n = 0;
    for (const [id, ac] of this.running) {
      if (match && !match(this.runningTool.get(id) ?? "")) continue;
      ac.abort(new ToolError("cancelled", reason));
      n++;
    }
    return n;
  }

  private remember(out: InvokeResult) {
    const now = Date.now();
    for (const [id, f] of this.finished) if (now - f.at > RESULT_TTL_MS) this.finished.delete(id);
    this.finished.set(out.call_id, { at: now, out });
    while (this.finished.size > RESULT_MAX)
      this.finished.delete(this.finished.keys().next().value as string);
  }

  async handle(msg: unknown): Promise<Json | null> {
    const m = msg as Json;
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      if (m && typeof m === "object" && "id" in m)
        return err(m.id, INVALID_REQUEST, "invalid request");
      return null;
    }
    const isNote = !("id" in m);
    const params = m.params ?? {};
    try {
      if (typeof params !== "object" || Array.isArray(params))
        throw new RpcError(INVALID_PARAMS, "params must be an object");
      const result = await this.call(m.method, params as Json);
      if (isNote || this.unwanted.has(result as object)) return null;
      return { jsonrpc: "2.0", id: m.id, result };
    } catch (e) {
      if (isNote) return null;
      if (e instanceof RpcError) return err(m.id, e.code, e.message);
      return err(m.id, INTERNAL, `internal error: ${(e as Error)?.name ?? "Error"}`);
    }
  }

  private async call(method: string, p: Json): Promise<unknown> {
    switch (method) {
      case "tool.invoke":
        return this.invoke(p);
      case "tool.cancel": {
        const cid = p.call_id;
        const ac = typeof cid === "string" ? this.running.get(cid) : undefined;
        if (ac) ac.abort(CANCELLED);
        return { call_id: cid, cancelled: !!ac };
      }
      case "node.ping":
        return { ok: true };
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  /** Runs a tool once per call_id: a repeat while it runs joins that run, a repeat within the TTL gets the stored result. */
  async invoke(p: Json): Promise<InvokeResult> {
    const callId = p.call_id;
    if (typeof callId !== "string" || !callId || typeof p.tool !== "string")
      throw new RpcError(INVALID_PARAMS, "tool.invoke needs call_id and tool");
    const same = this.inflight.get(callId);
    if (same) return same;
    const done = this.finished.get(callId);
    if (done && Date.now() - done.at <= RESULT_TTL_MS) return { ...done.out };
    const run = this.run(callId, p.tool, p);
    this.inflight.set(callId, run);
    try {
      const out = await run;
      if (!QUIET.has(p.tool)) this.remember(out);
      return out;
    } finally {
      this.inflight.delete(callId);
    }
  }

  /** A call of the agent's is running. */
  get isBusy(): boolean {
    return [...this.runningTool.values()].some((tool) => !QUIET.has(tool));
  }

  private async run(callId: string, tool: string, p: Json): Promise<InvokeResult> {
    const args = (p.args ?? {}) as ToolArgs;
    if (typeof args !== "object" || Array.isArray(args))
      throw new RpcError(INVALID_PARAMS, "args must be an object");

    const fail = (code: string, message: string): InvokeResult => ({
      call_id: callId,
      ok: false,
      result: { error: { code, message } },
      truncated: false,
    });
    const fn = this.o.tools[tool];
    if (!fn) return fail("unknown_tool", `this node does not provide tool ${JSON.stringify(tool)}`);
    if (await this.o.isPaused?.())
      return fail("paused", "Vixi is paused in this browser (the user paused it in the extension)");

    const def = this.o.defaultTimeoutS ?? 60;
    const max = this.o.maxTimeoutS ?? 300;
    const t = typeof p.timeout_s === "number" && p.timeout_s > 0 ? Math.min(p.timeout_s, max) : def;
    const ac = new AbortController();
    this.running.set(callId, ac);
    this.runningTool.set(callId, tool);
    const report = QUIET.has(tool) ? undefined : this.o.onActivity;
    report?.({ phase: "start", callId, tool, args });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let out: InvokeResult;
    try {
      const aborted = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => ac.abort(new ToolError("timeout", `${tool} did not finish within ${t} s`)),
          t * 1000,
        );
        ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true });
      });
      const enter = (tab: number, step: number) => this.o.onEnter?.(callId, tab, step);
      const result = await Promise.race([
        fn(args, {
          ...{ callId, tool, signal: ac.signal, enter },
          session: typeof p.session === "string" ? p.session : undefined,
        }),
        aborted,
      ]);
      const truncated = !!(
        result &&
        typeof result === "object" &&
        (result as { truncated?: unknown }).truncated === true
      );
      out = { call_id: callId, ok: true, result, truncated };
    } catch (e) {
      if (e instanceof ToolError) out = fail(e.code, e.message);
      else out = fail("invalid", (e as Error)?.message ?? String(e));
    } finally {
      clearTimeout(timer);
      this.running.delete(callId);
      this.runningTool.delete(callId);
    }
    if (ac.signal.reason === CANCELLED) this.unwanted.add(out);
    const code = out.ok ? undefined : (out.result as { error: { code: string } }).error.code;
    report?.({ phase: "end", callId, tool, args, ok: out.ok, code });
    return out;
  }
}

function err(id: unknown, code: number, message: string): Json {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
