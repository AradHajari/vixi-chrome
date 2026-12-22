// Per-tab DevTools logs fed by chrome.debugger events: console, uncaught errors, browser log entries, network
// requests and JavaScript dialogs. Pure (no chrome.* calls) so it is unit-tested without a browser.
// While a tab is in Vixi's session the debugger stays attached, so these fill as the page runs; Runtime.enable also
// replays the console messages the page logged before we attached.

import {
  clipWhole,
  redactBody,
  redactTokens,
  redactUrl,
  redactUrlsInText,
} from "../../shared/redact";
import { isBlockedUrl } from "./policy";

export const MAX_CONSOLE = 500;
export const MAX_REQUESTS = 500;
export const MAX_TEXT = 2000;

/** The kinds of request a page makes to do what it was asked, and not to look right or be measured. */
const WORK = new Set(["Document", "XHR", "Fetch", "Script"]);
/** Still open after this long, a request may never end (a long poll, a stream): the page is not waiting for it. */
const LONG_MS = 3000;
/** One that did end within this time was only slow. */
const SLOW_MS = 15_000;
/** Cancelled by the page, or kept from leaving the browser by an ad blocker: not a failure of the site. */
const NO_FAILURE = /^canceled|ERR_ABORTED|ERR_BLOCKED_BY_/;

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

const parse = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};
const failed = (r: RequestRecord) => !!r.failed || (r.status ?? 0) >= 400;
const outcome = (r: RequestRecord) =>
  r.failed ?? (r.status != null ? String(r.status) : r.finished ? "done" : "pending");

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
  hasBrowserHandler?: boolean;
  at: number;
}

const SECRET_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie)$|(?:^|-)(?:auth|key|token|secret|apikey|password|session(?:id)?|sid|signature|credentials?|authorization)(?:-|$)/i;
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
  /** When the page last got an answer it has yet to show. What came with the document is shown once that has loaded. */
  lastAnswerAt = 0;
  private documentLoading = false;
  /** When the document was there and its scripts had run; 0 until then, and from the moment another one loads. */
  domReadyAt = 0;
  private mainFrame = "";
  /** What does not end, by method and address. */
  private endless = new Set<string>();
  private host = "";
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
          this.inflight.delete(id);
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
        const rec = this.ended(String(p.requestId));
        if (!rec) break;
        rec.size = typeof p.encodedDataLength === "number" ? p.encodedDataLength : rec.size;
        if (typeof p.timestamp === "number")
          rec.durationMs = Math.max(0, Math.round(p.timestamp * 1000 - rec.startedMs));
        break;
      }
      case "Network.loadingFailed": {
        const rec = this.ended(String(p.requestId));
        if (!rec) break;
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
        if (!recOf(p.frame).parentId) this.onNavigated(recOf(p.frame));
        break;
      case "Page.frameStartedLoading":
        if (!this.mainFrame || p.frameId === this.mainFrame) this.startLoading();
        break;
      case "Page.domContentEventFired":
        this.domReadyAt = this.now();
        this.documentLoading = false;
        break;
      default:
    }
  }

  private safeBody(s: string): string {
    return SECRET_BODY.test(s)
      ? "[redacted: body looks like it holds credentials]"
      : redactBody(clipWhole(s, 2000));
  }

  private onNavigated(frame: Record<string, unknown>) {
    const own = String(frame.loaderId); // the request for the document itself, which came first
    this.order = this.order.filter((id) => id === own);
    for (const id of this.requests.keys()) if (id !== own) this.requests.delete(id);
    for (const id of this.inflight) if (id !== own) this.inflight.delete(id);
    this.startLoading();
    this.mainFrame = String(frame.id ?? "");
    this.host = parse(String(frame.url))?.host ?? "";
  }

  private startLoading() {
    this.domReadyAt = 0;
    this.documentLoading = true;
  }

  private ended(id: string): RequestRecord | undefined {
    const now = this.now();
    this.inflight.delete(id);
    this.lastNetAt = now;
    const rec = this.requests.get(id);
    if (!rec) return undefined;
    rec.finished = true;
    if (WORK.has(rec.type) && !this.documentLoading) this.lastAnswerAt = now;
    if (now - rec.at < SLOW_MS) this.endless.delete(this.address(rec));
    return rec;
  }

  /** "POST /api/orders", with the host when it is not the page's own. */
  private address(r: RequestRecord): string {
    const url = parse(r.url);
    const where = url && this.host === url.host ? url.pathname : r.url.split(/[?#]/)[0]!;
    return `${r.method} ${where.slice(0, 160)}`;
  }

  /** The number of the newest request: what `waitingFor` and `failures` count from. */
  get lastSeq(): number {
    return this.reqSeq;
  }

  /** The requests after number `seq` that the page is still waiting for. */
  waitingFor(seq = 0): string[] {
    const out: string[] = [];
    for (const id of this.inflight) {
      const r = this.requests.get(id);
      if (!r || r.seq <= seq || !WORK.has(r.type) || r.mime === "text/event-stream") continue;
      const what = this.address(r);
      if (this.now() - r.at > LONG_MS) this.endless.add(what);
      else if (!this.endless.has(what)) out.push(what);
    }
    return out;
  }

  /** The requests after number `seq` that the site refused or that never reached it, as "POST /api/orders 422". */
  failures(seq: number): string[] {
    const out = new Set<string>();
    for (const r of this.requests.values()) {
      if (r.seq <= seq || !failed(r) || r.type === "Script" || !WORK.has(r.type)) continue;
      if (!NO_FAILURE.test(r.failed ?? "")) out.add(`${this.address(r)} ${outcome(r)}`);
    }
    return [...out].slice(0, 3);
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

  /**
   * The requests as lines, "12 POST https://… 422 Fetch 340 ms 1.2 kB", with those that say the same in one. CORS
   * preflights are left out unless asked for by method.
   */
  networkQuery(
    o: {
      urlContains?: string;
      method?: string;
      failedOnly?: boolean;
      since?: number;
      limit?: number;
    } = {},
  ) {
    const method = o.method?.toUpperCase();
    const lines = new Map<string, { last: RequestRecord; times: number }>();
    let total = 0;
    for (const id of this.order) {
      const r = this.requests.get(id);
      if (!r) continue;
      if (o.since != null && r.seq <= o.since) continue;
      if (o.urlContains && !r.url.toLowerCase().includes(o.urlContains.toLowerCase())) continue;
      if (method ? r.method !== method : r.method === "OPTIONS") continue;
      if (o.failedOnly && !failed(r)) continue;
      total++;
      const same = `${r.method} ${r.url} ${outcome(r)}`;
      const times = (lines.get(same)?.times ?? 0) + 1;
      lines.delete(same); // the newest goes last
      lines.set(same, { last: r, times });
    }
    const limit = Math.max(1, Math.min(o.limit ?? 50, 300));
    const shown = [...lines.values()].slice(-limit);
    return {
      requests: shown.map(({ last: r, times }) =>
        [
          r.seq,
          r.method,
          redactUrl(r.url),
          outcome(r),
          r.type,
          r.durationMs != null ? `${r.durationMs} ms` : "",
          r.size ? `${(r.size / 1000).toFixed(1)} kB` : "",
          r.fromCache ? "cached" : "",
          r.blocked ? `blocked: ${r.blocked}` : "",
          times > 1 ? `×${times}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      ),
      total,
      last_seq: this.reqSeq,
      truncated: lines.size > shown.length,
      inflight: this.inflight.size,
    };
  }

  /** By its number in the list, or Chrome's own id. */
  request(id: string): RequestRecord | undefined {
    return this.requests.get(id) ?? [...this.requests.values()].find((r) => String(r.seq) === id);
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
