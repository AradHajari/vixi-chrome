// Just enough MCP (JSON-RPC 2.0 over newline-delimited stdio) for tools and the live preview's resource.
import type { Readable, Writable } from "node:stream";
import type { PreviewApp } from "../preview/app";

export const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const DEFAULT_PROTOCOL = "2025-11-25";

export type Content =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface CallResult {
  content: Content[];
  isError?: boolean;
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  /** Puts other ways in which models write the arguments the way the schema says, before that is checked. */
  understand?: (args: Record<string, unknown>) => Record<string, unknown>;
  /** Runs in the process the MCP client started, before the call may be forwarded to the shared daemon: work that
   * depends on this client (its working directory, its files) happens here. Throws an Error to refuse the call. */
  prepare?: (args: Record<string, unknown>) => Record<string, unknown>;
  /** `signal` aborts when the client cancels the request (notifications/cancelled). */
  run: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    sessionId?: string,
  ) => Promise<CallResult>;
}

type Json = Record<string, unknown>;

const rpcError = (id: unknown, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

export function createMcpHandler(o: {
  name: string;
  version: string;
  tools: ToolDef[];
  instructions?: string;
  preview?: PreviewApp | undefined;
}) {
  const { preview } = o;
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const inflight = new Map<unknown, AbortController>();
  return async function handle(msg: unknown): Promise<Json | null> {
    const m = msg as Json;
    if (!m || typeof m !== "object" || typeof m.method !== "string") {
      return m && typeof m === "object" && "id" in m
        ? rpcError(m.id, -32600, "Invalid request")
        : null;
    }
    const isNote = !("id" in m) || m.id === null;
    const params = (m.params && typeof m.params === "object" ? m.params : {}) as Json;
    const ok = (result: unknown) => (isNote ? null : { jsonrpc: "2.0", id: m.id, result });
    /** Runs what may take a while. The client may cancel it from now on, and then gets no answer. */
    const cancellable = async (run: (signal: AbortSignal) => Promise<Json | null>) => {
      const ac = new AbortController();
      if (!isNote) inflight.set(m.id, ac);
      try {
        const reply = await run(ac.signal);
        return ac.signal.aborted ? null : reply;
      } catch (e) {
        if (ac.signal.aborted) return null;
        throw e;
      } finally {
        inflight.delete(m.id);
      }
    };
    switch (m.method) {
      case "initialize": {
        preview?.initialize(params);
        const asked = params.protocolVersion;
        const protocolVersion =
          typeof asked === "string" && SUPPORTED_PROTOCOLS.includes(asked)
            ? asked
            : DEFAULT_PROTOCOL;
        return ok({
          protocolVersion,
          capabilities: { tools: {}, ...(preview ? { resources: {} } : {}) },
          serverInfo: { name: o.name, version: o.version },
          ...(o.instructions ? { instructions: o.instructions } : {}),
        });
      }
      case "ping":
        return ok({});
      case "notifications/cancelled":
        inflight.get(params.requestId)?.abort(new Error("cancelled by the client"));
        return null;
      case "resources/list":
        // The card's document is for the host, which knows it from the tools. In the list, the model might read it.
        return ok({ resources: [] });
      case "resources/templates/list":
        return ok({ resourceTemplates: [] });
      case "resources/read":
        return cancellable(async (signal) => {
          try {
            if (preview) return ok(await preview.read(params.uri, signal));
          } catch {
            /* not one of its addresses */
          }
          return isNote ? null : rpcError(m.id, -32002, "Unknown resource");
        });
      case "tools/list": {
        const tools = o.tools.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          ...(title ? { title } : {}),
          description,
          inputSchema,
          ...(annotations ? { annotations: { ...(title ? { title } : {}), ...annotations } } : {}),
        }));
        return ok({
          tools: preview ? [...tools.map((t) => preview.describe(t)), ...preview.tools] : tools,
        });
      }
      case "tools/call":
        return cancellable(async (signal) => {
          const shown = await preview?.callTool(String(params.name), params.arguments, signal);
          if (shown) return ok(shown);
          const tool = typeof params.name === "string" ? byName.get(params.name) : undefined;
          if (!tool)
            return isNote ? null : rpcError(m.id, -32602, `Unknown tool: ${String(params.name)}`);
          const failed = (text: string) => ok({ content: [{ type: "text", text }], isError: true });
          const given = (
            params.arguments && typeof params.arguments === "object" ? params.arguments : {}
          ) as Json;
          const args = tool.understand?.(given) ?? given;
          // The schema is the contract: a missing required argument or a value outside an enum is an error, never a
          // silent default (a close without `tab` must not pick one; `kind` must not reach a tool the schema leaves out).
          const problem = checkArgs(tool.inputSchema, args);
          if (problem) return failed(problem);
          signal.throwIfAborted();
          const run = () => tool.run(args, signal);
          try {
            return ok(await (preview ? preview.work(tool.name, params._meta, run, signal) : run()));
          } catch (e) {
            return failed((e as Error)?.message ?? String(e));
          }
        });
      default:
        if (isNote) return null;
        return rpcError(m.id, -32601, `Method not found: ${m.method}`);
    }
  };
}

/** Reads newline-delimited JSON-RPC from `input` and writes answers to `output`; requests run concurrently. Resolves once
 * `input` ends and every request has been answered, or as soon as `output` fails (the client is gone). */
export function serveStdio(
  handle: (msg: unknown) => Promise<Json | null>,
  input: Readable,
  output: Writable,
): Promise<void> {
  let buf = "";
  let gone = false;
  const pending = new Set<Promise<unknown>>();
  const write = (body: unknown) => {
    if (!gone) output.write(JSON.stringify(body) + "\n");
  };
  const line = (raw: string) => {
    const s = raw.trim();
    if (!s) return;
    let msg: unknown;
    try {
      msg = JSON.parse(s);
    } catch {
      write(rpcError(null, -32700, "Parse error"));
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const one of batch) {
      const p = handle(one)
        .then(
          (r) => r && write(r),
          (e) => write(rpcError((one as Json)?.id ?? null, -32603, String(e))),
        )
        .finally(() => pending.delete(p));
      pending.add(p);
    }
  };
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  return new Promise((resolve) => {
    output.on("error", () => {
      gone = true;
      resolve();
    });
    input.on("end", () => {
      line(buf);
      buf = "";
      void Promise.allSettled([...pending]).then(() => resolve());
    });
  });
}

function typeMatches(type: string, v: unknown): boolean {
  switch (type) {
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return Number.isInteger(v);
    case "boolean":
      return typeof v === "boolean";
    case "array":
      return Array.isArray(v);
    case "object":
      return typeof v === "object" && !Array.isArray(v);
    default:
      return true;
  }
}

/** Checks top-level arguments against a tool's schema, turning numbers into text where text is expected. */
export function checkArgs(schema: Record<string, unknown>, args: Json): string | null {
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const missing = required.filter((k) => args[k] == null || args[k] === "");
  if (missing.length) return `Missing required argument: ${missing.join(", ")}`;
  const props = (schema.properties ?? {}) as Record<string, { enum?: unknown[]; type?: unknown }>;
  const names = Object.keys(props);
  for (const k of Object.keys(args)) {
    const known = Object.hasOwn(props, k);
    // An argument the tool does not take is a mistake to report, not to drop: the model believes it was used. A tool that
    // takes nothing ignores what some client adapters add to an empty call.
    if (!known && schema.additionalProperties === false && names.length)
      return `Unknown argument: ${k}. This tool takes: ${names.join(", ")}`;
    if (!known) continue;
    const type = props[k]!.type;
    // Models often send ids as numbers (and a checkbox's value as true); where text is expected it means the same thing.
    if (
      type === "string" &&
      ((typeof args[k] === "number" && Number.isFinite(args[k])) || typeof args[k] === "boolean")
    )
      args[k] = String(args[k]);
    const v = args[k];
    if (v != null && typeof type === "string" && !typeMatches(type, v))
      return `Invalid ${k}: expected ${type === "integer" ? "an integer" : `a ${type}`}`;
    const allowed = props[k]!.enum;
    if (v != null && allowed && !allowed.includes(v))
      return `Invalid ${k}: ${JSON.stringify(v)}. Use one of: ${allowed.join(", ")}`;
  }
  return null;
}
