// Per-tab DevTools logs fed by chrome.debugger events: console, uncaught errors, browser log entries, network
// requests and JavaScript dialogs. Pure (no chrome.* calls) so it is unit-tested without a browser.
// While a tab is in Vixi's session the debugger stays attached, so these fill as the page runs; Runtime.enable also
// replays the console messages the page logged before we attached.

import { clipWhole, redactTokens, redactUrl, redactUrlsInText } from "../../shared/redact";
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

const SECRET_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:^|-)(?:auth|key|token|secret|apikey|password|session|signature|credentials?|authorization)(?:-|$)/i;
export { redactUrl };
const SECRET_BODY =
  /pass(?:word|wd|code)|token|secret|card|\b(?:cvv|cvc|otp|ssn)\b|\bcode=|api[-_]?key|jwt|bearer|saml|assertion|credential/i;

export function redactHeaders(
  h: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!h) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h))
    out[k] =
      SECRET_HEADER.test(k) && !/^access-control-/i.test(k)
        ? "[redacted]"
        : // Location and Referer carry OAuth codes and signed links.
          redactTokens(redactUrlsInText(clipWhole(String(v), 4000))).slice(0, 500);
  return out;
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
  private seq = 0;
  private reqSeq = 0;
  /** Requests started and not yet finished (network-idle detection). */
  inflight = new Set<string>();
  lastNetAt = 0;
  attachedAt = 0;
  private dialogWatchers = new Set<() => void>();

  constructor(private now: () => number = Date.now) {}

  addConsole(e: Omit<ConsoleEntry, "id" | "at"> & { at?: number }) {
    // Clipped first: a page can log megabytes, and redaction runs on the worker every tab shares.
    const clean = redactTokens(clipWhole(e.text, 4 * MAX_TEXT));
    const text =
      e.text.length > MAX_TEXT
        ? `${clean.slice(0, MAX_TEXT)}… (+${e.text.length - MAX_TEXT} chars)`
        : clean;
    this.console.push({ ...e, text, id: ++this.seq, at: e.at ?? this.now() });
    if (this.console.length > MAX_CONSOLE)
      this.console.splice(0, this.console.length - MAX_CONSOLE);
  }

  /** Feed one CDP event. Unknown methods are ignored. */
  onEvent(method: string, p: Record<string, unknown>): void {
    const recOf = (v: unknown): Record<string, unknown> =>
      v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    switch (method) {
      case "Runtime.consoleAPICalled": {
        const level = CONSOLE_LEVEL[String(p.type)] ?? "log";
        const text = (p.args as RemoteObject[] | undefined)?.map(renderRemote).join(" ") ?? "";
        const st = recOf(p.stackTrace) as { callFrames?: StackFrame[] };
        const f = st.callFrames?.[0];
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
        const d = recOf(p.exceptionDetails);
        const exc = recOf(d.exception);
        const text = exc.description ?? d.text ?? "Uncaught exception";
        this.addConsole({
          level: "exception",
          text: String(text),
          url: d.url ? redactUrl(String(d.url)) : undefined,
          line: typeof d.lineNumber === "number" ? d.lineNumber + 1 : undefined,
          column: typeof d.columnNumber === "number" ? d.columnNumber + 1 : undefined,
          stack: stackText(d.stackTrace as { callFrames?: StackFrame[] } | undefined),
          source: "javascript",
          at: typeof p.timestamp === "number" ? Math.round(p.timestamp) : undefined,
        });
        break;
      }
      case "Log.entryAdded": {
        const e = recOf(p.entry);
        const level = CONSOLE_LEVEL[String(e.level)] ?? "log";
        const text = String(e.text ?? "");
        const violation =
          e.source === "security" || /Content Security Policy|Refused to/i.test(text);
        this.addConsole({
          level: violation ? "violation" : level,
          text,
          url: e.url ? redactUrl(String(e.url)) : undefined,
          line: typeof e.lineNumber === "number" ? e.lineNumber + 1 : undefined,
          source: String(e.source ?? "browser"),
          stack: stackText(e.stackTrace as { callFrames?: StackFrame[] } | undefined),
        });
        break;
      }
      case "Network.requestWillBeSent": {
        const id = String(p.requestId);
        const r = recOf(p.request);
        const prev = this.requests.get(id);
        const redir = p.redirectResponse ? recOf(p.redirectResponse) : null;
        if (prev && redir) {
          prev.status = typeof redir.status === "number" ? redir.status : undefined;
          prev.statusText = typeof redir.statusText === "string" ? redir.statusText : undefined;
          prev.finished = true;
          const rid = `${id}~r${++this.reqSeq}`;
          this.requests.delete(id);
          this.requests.set(rid, prev);
          this.order[this.order.indexOf(id)] = rid;
          prev.id = rid;
        }
        if (isBlockedUrl(String(r.url ?? ""))) break; // requests to the paired server are never recorded
        const init = recOf(p.initiator);
        const rec: RequestRecord = {
          id,
          seq: ++this.reqSeq,
          at: this.now(),
          method: String(r.method ?? "GET"),
          url: redactUrl(String(r.url ?? "")),
          type: String(p.type ?? "Other"),
          requestHeaders: redactHeaders(r.headers as Record<string, unknown> | undefined),
          postData: typeof r.postData === "string" ? this.safeBody(r.postData) : undefined,
          initiator: init.url
            ? redactUrl(String(init.url))
            : typeof init.type === "string"
              ? init.type
              : undefined,
          redirectedFrom: prev && redir ? prev.url : undefined,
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
        const r = recOf(p.response);
        rec.status = typeof r.status === "number" ? r.status : undefined;
        rec.statusText = typeof r.statusText === "string" ? r.statusText : undefined;
        rec.mime = typeof r.mimeType === "string" ? r.mimeType : undefined;
        rec.responseHeaders = redactHeaders(r.headers as Record<string, unknown> | undefined);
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
          ? `canceled (${String(p.errorText ?? "")})`.trim()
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
          defaultPrompt: typeof p.defaultPrompt === "string" ? p.defaultPrompt : undefined,
          url: p.url ? redactUrl(String(p.url)) : undefined,
          hasBrowserHandler: !!p.hasBrowserHandler,
          at: this.now(),
        };
        for (const f of [...this.dialogWatchers]) f();
        break;
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        break;
      case "Page.frameNavigated":
        // A new top-level document: the request list starts over (the console keeps its history across reloads).
        if (!recOf(p.frame).parentId) this.onNavigated();
        break;
      default:
    }
  }

  private safeBody(s: string): string {
    return SECRET_BODY.test(s)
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
  consoleQuery(o: { level?: string; since?: number; limit?: number; contains?: string } = {}) {
    const levels =
      o.level && o.level !== "all"
        ? o.level.split(",").map((s) => (s.trim() === "warning" ? "warn" : s.trim()))
        : null;
    const want = (e: ConsoleEntry) => {
      if (o.since != null && e.id <= o.since) return false;
      if (o.contains && !e.text.toLowerCase().includes(o.contains.toLowerCase())) return false;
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
      if (o.failedOnly && !(r.failed || (r.status ?? 0) >= 400)) continue;
      rows.push(r);
    }
    const limit = Math.max(1, Math.min(o.limit ?? 50, 300));
    const shown = rows.slice(-limit);
    return {
      requests: shown.map((r) => ({
        id: r.id,
        seq: r.seq,
        method: r.method,
        url: redactUrl(r.url),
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
}

/** Domains enabled on attach, in order. */
export const ENABLE_COMMANDS: Array<[string, Record<string, unknown>]> = [
  ["Page.enable", {}],
  ["Runtime.enable", {}],
  ["Log.enable", {}],
  ["Network.enable", { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000 }],
  // A background tab is hidden: no animation frames, throttled timers. Focus emulation makes it render and run
  // like the visible tab, so trusted input and screenshots work without selecting it on the user's screen.
  ["Emulation.setFocusEmulationEnabled", { enabled: true }],
];
