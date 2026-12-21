// Per-tab DevTools logs fed by chrome.debugger events: console, uncaught errors, browser log entries, network
// requests, JavaScript dialogs and downloads. Pure (no chrome.* calls) so it is unit-tested without a browser.
// While a tab is in Vixi's session the debugger stays attached, so these fill as the page runs; Runtime.enable also
// replays the console messages the page logged before we attached.

import { ToolError } from "../hnp";
import { isBlockedUrl } from "./policy";

export const MAX_CONSOLE = 500;
export const MAX_REQUESTS = 500;
export const MAX_TEXT = 2000;

export interface ConsoleEntry {
  id: number;
  at: number;
  /** log | info | warn | error | debug | exception | violation | network (browser-generated) */
  level: string;
  text: string;
  url?: string;
  line?: number;
  column?: number;
  stack?: string;
  source?: string;
}

export interface RequestRecord {
  id: string;
  seq: number;
  at: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  statusText?: string;
  mime?: string;
  size?: number;
  durationMs?: number;
  fromCache?: boolean;
  failed?: string;
  blocked?: string;
  initiator?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  redirectedFrom?: string;
  finished: boolean;
  startedMs: number;
}

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
  hasBrowserHandler?: boolean;
  at: number;
}

export interface DownloadRecord {
  guid: string;
  url: string;
  filename: string;
  state: "in_progress" | "completed" | "canceled";
  receivedBytes: number;
  totalBytes: number;
  at: number;
}

const SECRET_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-amz-security-token|x-goog-api-key)$/i;
const SECRET_PARAM =
  /^(access_token|id_token|refresh_token|token|api[-_]?key|key|secret|client_secret|password|passwd|pwd|code|auth|authorization|sig|signature|session|sessionid|sid|jwt|otp)$/i;

export function redactHeaders(
  h: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!h) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h))
    out[k] = SECRET_HEADER.test(k) ? "[redacted]" : String(v).slice(0, 500);
  return out;
}

/** The URL with token-looking query values replaced (a signed link or OAuth code must not reach the chat). */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_PARAM.test(k)) {
        u.searchParams.set(k, "[redacted]");
        changed = true;
      }
    }
    if (u.password) {
      u.password = "";
      changed = true;
    }
    return changed ? u.toString().replace(/%5Bredacted%5D/gi, "[redacted]") : raw;
  } catch {
    return raw.slice(0, 500);
  }
}

interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  preview?: {
    properties?: Array<{ name: string; value?: string; type?: string }>;
    overflow?: boolean;
  };
}

export function renderRemote(o: RemoteObject | undefined): string {
  if (!o) return "";
  if (o.type === "string") return String(o.value ?? "");
  if (o.unserializableValue != null) return o.unserializableValue;
  if (o.value !== undefined && o.type !== "object") return String(o.value);
  if (o.subtype === "error" && o.description) return o.description.split("\n")[0]!;
  if (o.preview?.properties?.length) {
    const body = o.preview.properties
      .map((p) => `${p.name}: ${p.type === "string" ? JSON.stringify(p.value) : p.value}`)
      .join(", ");
    const head =
      o.subtype === "array"
        ? ""
        : o.description && o.description !== "Object"
          ? `${o.description} `
          : "";
    return o.subtype === "array"
      ? `[${o.preview.properties.map((p) => (p.type === "string" ? JSON.stringify(p.value) : p.value)).join(", ")}${o.preview.overflow ? ", …" : ""}]`
      : `${head}{${body}${o.preview.overflow ? ", …" : ""}}`;
  }
  return o.description ?? (o.value === null ? "null" : (o.type ?? ""));
}

const CONSOLE_LEVEL: Record<string, string> = {
  log: "log",
  info: "info",
  debug: "debug",
  warning: "warn",
  error: "error",
  assert: "error",
  trace: "debug",
  dir: "log",
  table: "log",
  verbose: "debug",
};

interface StackFrame {
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  functionName?: string;
}
const stackText = (st?: { callFrames?: StackFrame[] }) =>
  st?.callFrames
    ?.slice(0, 6)
    .map(
      (f) =>
        `${f.functionName || "(anonymous)"} (${redactUrl(f.url ?? "")}:${(f.lineNumber ?? 0) + 1}:${(f.columnNumber ?? 0) + 1})`,
    )
    .join("\n");

export class TabLog {
  console: ConsoleEntry[] = [];
  requests = new Map<string, RequestRecord>();
  order: string[] = [];
  dialog: DialogInfo | null = null;
  downloads = new Map<string, DownloadRecord>();
  private seq = 0;
  private reqSeq = 0;
  /** Requests started and not yet finished (network-idle detection). */
  inflight = new Set<string>();
  lastNetAt = 0;
  attachedAt = 0;
  private dialogWatchers = new Set<() => void>();

  constructor(private now: () => number = Date.now) {}

  addConsole(e: Omit<ConsoleEntry, "id" | "at"> & { at?: number }) {
    const text =
      e.text.length > MAX_TEXT
        ? `${e.text.slice(0, MAX_TEXT)}… (+${e.text.length - MAX_TEXT} chars)`
        : e.text;
    this.console.push({ ...e, text, id: ++this.seq, at: e.at ?? this.now() });
    if (this.console.length > MAX_CONSOLE)
      this.console.splice(0, this.console.length - MAX_CONSOLE);
  }

  /** Feed one CDP event. Unknown methods are ignored. */
  onEvent(method: string, p: Record<string, any>): void {
    switch (method) {
      case "Runtime.consoleAPICalled": {
        const level = CONSOLE_LEVEL[String(p.type)] ?? "log";
        const text = (p.args as RemoteObject[] | undefined)?.map(renderRemote).join(" ") ?? "";
        const f = p.stackTrace?.callFrames?.[0] as StackFrame | undefined;
        this.addConsole({
          level,
          text,
          url: f?.url ? redactUrl(f.url) : undefined,
          line: f?.lineNumber != null ? f.lineNumber + 1 : undefined,
          column: f?.columnNumber != null ? f.columnNumber + 1 : undefined,
          at: typeof p.timestamp === "number" ? Math.round(p.timestamp) : undefined,
          source: "console",
        });
        break;
      }
      case "Runtime.exceptionThrown": {
        const d = p.exceptionDetails ?? {};
        const text = d.exception?.description ?? d.text ?? "Uncaught exception";
        this.addConsole({
          level: "exception",
          text: String(text),
          url: d.url ? redactUrl(String(d.url)) : undefined,
          line: d.lineNumber != null ? d.lineNumber + 1 : undefined,
          column: d.columnNumber != null ? d.columnNumber + 1 : undefined,
          stack: stackText(d.stackTrace),
          source: "javascript",
          at: typeof p.timestamp === "number" ? Math.round(p.timestamp) : undefined,
        });
        break;
      }
      case "Log.entryAdded": {
        const e = p.entry ?? {};
        const level = CONSOLE_LEVEL[String(e.level)] ?? "log";
        const text = String(e.text ?? "");
        const violation =
          e.source === "security" || /Content Security Policy|Refused to/i.test(text);
        this.addConsole({
          level: violation ? "violation" : level,
          text,
          url: e.url ? redactUrl(String(e.url)) : undefined,
          line: e.lineNumber != null ? e.lineNumber + 1 : undefined,
          source: String(e.source ?? "browser"),
          stack: stackText(e.stackTrace),
        });
        break;
      }
      case "Network.requestWillBeSent": {
        const id = String(p.requestId);
        const r = p.request ?? {};
        const prev = this.requests.get(id);
        if (prev && p.redirectResponse) {
          prev.status = p.redirectResponse.status;
          prev.statusText = p.redirectResponse.statusText;
          prev.finished = true;
          // The redirect target is a new record under a derived id; the original keeps its own status.
          const rid = `${id}~r${++this.reqSeq}`;
          this.requests.delete(id);
          this.requests.set(rid, prev);
          this.order[this.order.indexOf(id)] = rid;
          prev.id = rid;
        }
        if (isBlockedUrl(String(r.url ?? ""))) break; // requests to Vixi's own hosts (they may carry the account's tokens) are never recorded
        const rec: RequestRecord = {
          id,
          seq: ++this.reqSeq,
          at: this.now(),
          method: String(r.method ?? "GET"),
          url: redactUrl(String(r.url ?? "")),
          type: String(p.type ?? "Other"),
          requestHeaders: redactHeaders(r.headers),
          postData: typeof r.postData === "string" ? this.safeBody(r.postData) : undefined,
          initiator: p.initiator?.url ? redactUrl(String(p.initiator.url)) : p.initiator?.type,
          redirectedFrom: prev && p.redirectResponse ? prev.url : undefined,
          finished: false,
          startedMs: typeof p.timestamp === "number" ? p.timestamp * 1000 : this.now(),
        };
        this.requests.set(id, rec);
        this.order.push(id);
        this.inflight.add(id);
        this.lastNetAt = this.now();
        while (this.order.length > MAX_REQUESTS) this.requests.delete(this.order.shift()!);
        break;
      }
      case "Network.responseReceived": {
        const rec = this.requests.get(String(p.requestId));
        if (!rec) break;
        const r = p.response ?? {};
        rec.status = r.status;
        rec.statusText = r.statusText;
        rec.mime = r.mimeType;
        rec.responseHeaders = redactHeaders(r.headers);
        rec.fromCache = !!(r.fromDiskCache || r.fromPrefetchCache || r.fromServiceWorker);
        if (p.type) rec.type = String(p.type);
        break;
      }
      case "Network.loadingFinished": {
        const rec = this.requests.get(String(p.requestId));
        this.inflight.delete(String(p.requestId));
        this.lastNetAt = this.now();
        if (!rec) break;
        rec.finished = true;
        rec.size = typeof p.encodedDataLength === "number" ? p.encodedDataLength : rec.size;
        if (typeof p.timestamp === "number")
          rec.durationMs = Math.max(0, Math.round(p.timestamp * 1000 - rec.startedMs));
        break;
      }
      case "Network.loadingFailed": {
        const rec = this.requests.get(String(p.requestId));
        this.inflight.delete(String(p.requestId));
        this.lastNetAt = this.now();
        if (!rec) break;
        rec.finished = true;
        rec.failed = p.canceled
          ? `canceled (${p.errorText ?? ""})`.trim()
          : String(p.errorText ?? "failed");
        if (p.blockedReason) rec.blocked = String(p.blockedReason);
        if (typeof p.timestamp === "number")
          rec.durationMs = Math.max(0, Math.round(p.timestamp * 1000 - rec.startedMs));
        break;
      }
      case "Page.javascriptDialogOpening":
        this.dialog = {
          type: String(p.type),
          message: String(p.message ?? ""),
          defaultPrompt: p.defaultPrompt,
          url: p.url ? redactUrl(String(p.url)) : undefined,
          hasBrowserHandler: !!p.hasBrowserHandler,
          at: this.now(),
        };
        for (const f of [...this.dialogWatchers]) f();
        break;
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        break;
      case "Page.downloadWillBegin":
        this.downloads.set(String(p.guid), {
          guid: String(p.guid),
          url: redactUrl(String(p.url ?? "")),
          filename: String(p.suggestedFilename ?? ""),
          state: "in_progress",
          receivedBytes: 0,
          totalBytes: 0,
          at: this.now(),
        });
        break;
      case "Page.downloadProgress": {
        const d = this.downloads.get(String(p.guid));
        if (!d) break;
        d.receivedBytes = Number(p.receivedBytes ?? d.receivedBytes);
        d.totalBytes = Number(p.totalBytes ?? d.totalBytes);
        d.state =
          p.state === "completed"
            ? "completed"
            : p.state === "canceled"
              ? "canceled"
              : "in_progress";
        break;
      }
      case "Page.frameNavigated":
        // A new top-level document: the request list starts over (the console keeps its history across reloads, like DevTools' Preserve log off).
        if (!p.frame?.parentId) this.onNavigated();
        break;
      default:
    }
  }

  private safeBody(s: string): string {
    return /password|passwd|token|secret|card/i.test(s)
      ? "[redacted: body looks like it holds credentials]"
      : s.slice(0, 2000);
  }

  private onNavigated() {
    this.requests.clear();
    this.order = [];
    this.inflight.clear();
  }

  /** Calls `cb` whenever a dialog opens on this tab; returns the unsubscribe function. */
  watchDialog(cb: () => void): () => void {
    this.dialogWatchers.add(cb);
    return () => this.dialogWatchers.delete(cb);
  }

  // ---- queries (what the tools return)
  consoleQuery(
    o: { level?: string; since?: number; limit?: number; contains?: string; pattern?: RegExp } = {},
  ) {
    const levels = o.level && o.level !== "all" ? o.level.split(",").map((s) => s.trim()) : null;
    const want = (e: ConsoleEntry) => {
      if (o.since != null && e.id <= o.since) return false;
      if (o.contains && !e.text.toLowerCase().includes(o.contains.toLowerCase())) return false;
      if (o.pattern && !o.pattern.test(e.text)) return false;
      if (!levels) return true;
      if (levels.includes("error"))
        return ["error", "exception", "violation"].includes(e.level) || levels.includes(e.level);
      return levels.includes(e.level);
    };
    const all = this.console.filter(want);
    const limit = Math.max(1, Math.min(o.limit ?? 100, 500));
    const entries = all.slice(-limit);
    return {
      entries,
      total: all.length,
      last_id: this.console.at(-1)?.id ?? 0,
      truncated: all.length > entries.length,
    };
  }

  networkQuery(
    o: {
      urlContains?: string;
      urlPattern?: RegExp;
      status?: string;
      method?: string;
      type?: string;
      failedOnly?: boolean;
      since?: number;
      limit?: number;
    } = {},
  ) {
    const rows: RequestRecord[] = [];
    for (const id of this.order) {
      const r = this.requests.get(id);
      if (!r) continue;
      if (o.since != null && r.seq <= o.since) continue;
      if (o.urlContains && !r.url.toLowerCase().includes(o.urlContains.toLowerCase())) continue;
      if (o.urlPattern && !o.urlPattern.test(r.url)) continue;
      if (o.method && r.method.toUpperCase() !== o.method.toUpperCase()) continue;
      if (o.type && r.type.toLowerCase() !== o.type.toLowerCase()) continue;
      if (o.failedOnly && !(r.failed || (r.status ?? 0) >= 400)) continue;
      if (o.status) {
        const s = String(r.status ?? "");
        const w = o.status.toLowerCase();
        if (/^\dxx$/.test(w) ? s[0] !== w[0] : s !== w) continue;
      }
      rows.push(r);
    }
    const limit = Math.max(1, Math.min(o.limit ?? 50, 300));
    const shown = rows.slice(-limit);
    return {
      requests: shown.map((r) => ({
        id: r.id,
        method: r.method,
        url: r.url.length > 300 ? `${r.url.slice(0, 300)}…` : r.url,
        status: r.status ?? null,
        type: r.type,
        mime: r.mime,
        size: r.size,
        duration_ms: r.durationMs,
        from_cache: r.fromCache || undefined,
        failed: r.failed,
        blocked: r.blocked,
        pending: !r.finished || undefined,
      })),
      total: rows.length,
      last_seq: rows.at(-1)?.seq ?? this.reqSeq,
      truncated: rows.length > shown.length,
      inflight: this.inflight.size,
    };
  }

  request(id: string): RequestRecord | undefined {
    return this.requests.get(id);
  }

  clear(what: "console" | "network" | "all" = "all") {
    if (what !== "network") this.console = [];
    if (what !== "console") {
      this.requests.clear();
      this.order = [];
      this.inflight.clear();
    }
  }
}

/** Domains enabled on attach, in order. */
export const ENABLE_COMMANDS: Array<[string, Record<string, unknown>]> = [
  ["Page.enable", {}],
  ["Runtime.enable", {}],
  ["Log.enable", {}],
  ["Network.enable", { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000 }],
];

/** A model-given regular expression (case-insensitive), or an `invalid` error that says what is wrong. */
export function userRegex(v: unknown, what: string): RegExp | undefined {
  if (v == null || v === "") return undefined;
  if (typeof v !== "string" || v.length > 300)
    throw new ToolError(
      "invalid",
      `${what} must be a regular expression string of at most 300 characters`,
    );
  try {
    return new RegExp(v, "i");
  } catch (e) {
    throw new ToolError(
      "invalid",
      `${what} is not a valid regular expression: ${(e as Error).message}`,
    );
  }
}
