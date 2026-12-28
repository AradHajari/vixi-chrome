// The extension's server side: pairing over HTTP, the `/ws/browser-extension` JSON-RPC socket, and
// tool.invoke round trips (docs/PROTOCOL.md).
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { redactUrl } from "../shared/redact";
import { WebSocket, WebSocketServer } from "ws";
import { type DeviceStore, type PairingCodes, normalizeCode } from "./store";
import type { Bounds } from "../preview/session";

export const RPC_PATH = "/mcp-rpc";
export const PAIR_PATH = "/api/browser-extension/pair";
export const WS_PATH = "/ws/browser-extension";
/** The extension sends `vixi-browser-2, n.<nonce>`; the server proves its identity before the token is sent. */
export const SUBPROTOCOL_V2 = "vixi-browser-2";
const AUTH_TIMEOUT_MS = 10_000;
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_REPLACED = 4409;
export const MAX_TIMEOUT_S = 960;
/** A call from another process of the same user, with the files of an upload in it (upload.ts). */
const MAX_RPC_BODY = 80 * 1024 * 1024;
const GRACE_MS = 5_000;
/** The longest a call waits for the tabs of a browser that has just connected. */
export const TABS_MS = 2_000;
/** The longest a call waits for a browser to connect again: the extension tries after 1 s, and then less and less often. */
const RETURN_MS = 5000;
/** The same when this server has only just started: it may have tried many times. */
export const START_MS = 20_000;

const WORK = ["on", "held", "private"] as const;
export type Work = (typeof WORK)[number];

export interface Tab {
  tabId: number;
  title: string;
  url: string;
  active: boolean;
  agent?: true;
  /** Set while Vixi is using it. held: the user has it. private: it shows what Vixi may not read. */
  work?: Work;
  /** Of the one on top in a window: where on the screen that is, as left, top, width and height. */
  bounds?: Bounds;
}

export interface ToolOutcome {
  ok: boolean;
  result: unknown;
  truncated: boolean;
}

interface Live {
  /** From when the browser started until it closes: only so long does a number mean the same tab. */
  run?: string;
  ws: WebSocket;
  /** None before the browser has said which there are, soon after it has connected. */
  tabs?: Tab[];
  tools: string[];
  extensionVersion: string;
  pending: Map<number, (o: ToolOutcome) => void>;
  /** By the call's id: who wants to know in which tab a step of it starts. */
  entering: Map<string, OnEnter>;
}

type OnEnter = (tab: number, step?: number) => void;

export interface DeviceView {
  deviceId: string;
  label: string;
  browser: string;
  online: boolean;
  pairedAt: string;
  extensionVersion?: string;
  tabs: Tab[];
}

export type BridgeState =
  | { kind: "starting" }
  | { kind: "listening"; port: number }
  /** Another process holds the port (normally the owning vixi-chrome; server.ts then proxies to it). */
  | { kind: "inuse"; port: number }
  | { kind: "error"; port: number; message: string };

export class ToolCallError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sameSecret = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isBounds = (v: unknown): v is Bounds =>
  Array.isArray(v) && v.length === 4 && v.every((n) => Number.isFinite(n));

const toTab = (v: unknown): Tab | undefined => {
  if (!isRecord(v) || typeof v.tabId !== "number") return undefined;
  return {
    tabId: v.tabId,
    title: typeof v.title === "string" ? v.title : "",
    url: typeof v.url === "string" ? redactUrl(v.url) : "",
    active: v.active === true,
    ...(v.agent === true ? { agent: true as const } : {}),
    ...(WORK.includes(v.work as Work) ? { work: v.work as Work } : {}),
    ...(isBounds(v.bounds) ? { bounds: v.bounds } : {}),
  };
};

/** `vixi-browser-2, n.<nonce>` → nonce. */
export const readSubprotocolNonce = (header: string | undefined) => {
  const parts = (header ?? "").split(",").map((p) => p.trim());
  const m = parts[0] === SUBPROTOCOL_V2 ? /^n\.([A-Za-z0-9_-]{16,64})$/.exec(parts[1] ?? "") : null;
  return m ? m[1] : undefined;
};

/** Hosts this server answers to: only its loopback names, so a DNS-rebinding page (evil.test -> 127.0.0.1) gets nothing. */
export const allowedHost = (host: string | undefined, port: number) =>
  host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;

/** Browsers send Origin on every cross-origin request; extensions send a bare extension origin, web pages http(s). */
export const extensionOrComputer = (origin: string | undefined) =>
  origin === undefined ||
  /^(chrome-extension|moz-extension|safari-web-extension):\/\/[A-Za-z0-9-]+$/.test(origin);

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

export function firefoxManifestPath(distPath: string): string {
  return basename(distPath) === "dist"
    ? join(dirname(distPath), "dist-firefox", "manifest.json")
    : "dist-firefox/manifest.json";
}

function pairPage(input: {
  origin: string;
  code: string | null;
  distPath: string;
  devices: DeviceView[];
}): string {
  const meta = input.code
    ? `<meta name="vixi-browser-pair" content="${escapeHtml(JSON.stringify({ code: input.code, server: input.origin }))}">`
    : "";
  const online = input.devices.filter((d) => d.online);
  const status = online.length
    ? `Connected: ${online.map((d) => escapeHtml(d.label)).join(", ")}.`
    : input.devices.length
      ? "A browser is paired but not connected right now. Open your browser with the Vixi extension."
      : "No browser paired yet.";
  const link = input.code ? `${input.origin}/pair?code=${encodeURIComponent(input.code)}` : "";
  const codeBlock = input.code
    ? `<p><b>Click <strong>Connect</strong> in the Vixi extension popup — no typing needed.</b></p><button id="copy-link" type="button">Copy connection link</button><span id="copy-state" role="status" aria-live="polite"></span><p>Or type this code into the popup:</p><p class="code">${escapeHtml(input.code)}</p><script>history.replaceState(null,'','/pair');document.getElementById('copy-link').addEventListener('click',async()=>{const b=document.getElementById('copy-link');try{await navigator.clipboard.writeText(${JSON.stringify(link)});b.textContent='Copied!';document.getElementById('copy-state').textContent=' Copied!';setTimeout(()=>{b.textContent='Copy connection link';document.getElementById('copy-state').textContent=''},1600)}catch{document.getElementById('copy-state').textContent=' Copy the code above into the popup instead.'}})</script>`
    : `<p>Ask your agent to call <code>chrome_connect</code> for a pairing link.</p>`;
  const firefoxManifest = firefoxManifestPath(input.distPath);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Connect your browser to your agent</title>${meta}
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 20px;color:#222}button{font:600 15px system-ui;padding:10px 16px;border:0;border-radius:8px;background:#5b4bdb;color:white;cursor:pointer}
code{background:#f2f2f2;padding:1px 5px;border-radius:4px}.code{font:600 28px ui-monospace,monospace;letter-spacing:2px}
ol li{margin:4px 0}</style></head>
<body><h1>Connect your browser to your agent</h1><p>${status}</p>${codeBlock}
<h2>Install the extension</h2><p><b>Chrome / Chromium:</b></p><ol><li>Open <code>chrome://extensions</code></li><li>Turn on <b>Developer mode</b></li>
<li>Click <b>Load unpacked</b> and pick <code>${escapeHtml(input.distPath)}</code></li><li>Reload this page</li></ol>
<p><b>Firefox / Zen (temporary until signed):</b></p><ol><li>Open <code>about:debugging#/runtime/this-firefox</code></li>
<li>Click <b>Load Temporary Add-on…</b> and pick <code>${escapeHtml(firefoxManifest)}</code> (removed on browser restart)</li><li>Reload this page</li></ol>
<p>Only this computer can reach this page. Pause or disconnect any time from the extension.</p></body></html>`;
}

export interface BridgeOptions {
  store: DeviceStore;
  codes: PairingCodes;
  port: number;
  distPath: string;
  log?: (msg: string) => void;
}

/** Other vixi-chrome processes (one per agent session) forward chrome_* calls to the port owner over this route. */
export interface RpcRoute {
  secret: string;
  call: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    sessionId?: string,
  ) => Promise<unknown>;
}

/** The path of a request target, or "" when it is not a valid URL path. */
function pathOf(target: string | undefined): string {
  try {
    return new URL(target ?? "/", "http://x").pathname;
  } catch {
    return "";
  }
}

export class Bridge {
  state: BridgeState = { kind: "starting" };
  private live = new Map<string, Live>();
  private server: Server;
  private wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024 * 1024,
    handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL_V2) ? SUBPROTOCOL_V2 : false),
  });
  private startedAt = 0;
  /** When each browser was last there. */
  private readonly leftAt = new Map<string, number>();
  private nextId = 0;
  private rpc: RpcRoute | null = null;
  /** Whoever waits for a browser to connect, or to say which tabs it has. */
  private waiters = new Set<() => void>();
  /** A browser has said which tabs it has. */
  onTabs?: (deviceId: string) => void;

  constructor(private o: BridgeOptions) {
    this.server = createServer((req, res) => void this.http(req, res));
    this.server.requestTimeout = 30_000;
    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => undefined);
      if (
        pathOf(req.url) !== WS_PATH ||
        !allowedHost(req.headers.host, this.port) ||
        !extensionOrComputer(req.headers.origin)
      )
        return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, req));
    });
  }

  private log(msg: string) {
    this.o.log?.(msg);
  }

  setRpc(rpc: RpcRoute) {
    this.rpc = rpc;
  }

  /** Resolves once listening or once the port is known to be taken; may be called again to retry. */
  start(): Promise<BridgeState> {
    return new Promise((resolve) => {
      const onError = (e: NodeJS.ErrnoException) => {
        this.server.off("listening", onListening);
        this.state =
          e.code === "EADDRINUSE"
            ? { kind: "inuse", port: this.o.port }
            : { kind: "error", port: this.o.port, message: e.message };
        if (this.state.kind === "error") this.log(`bridge: ${this.state.message}`);
        resolve(this.state);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        const port = typeof addr === "object" && addr ? addr.port : this.o.port;
        this.state = { kind: "listening", port };
        this.startedAt = Date.now();
        this.log(`bridge: listening on http://127.0.0.1:${port}`);
        resolve(this.state);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.o.port, "127.0.0.1");
    });
  }

  get port(): number {
    return this.state.kind === "starting" ? this.o.port : this.state.port;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async close() {
    for (const l of this.live.values()) {
      this.failPending(l, "The vixi-chrome process owning the browser connection exited.");
      l.ws.terminate();
    }
    this.live.clear();
    if (!this.server.listening) return;
    const closed = new Promise<void>((r) => this.server.close(() => r()));
    this.server.closeAllConnections();
    await closed;
    this.state = { kind: "starting" };
  }

  /**
   * Waits for a browser, or without `deviceId` for any, that is about to connect again: it was there a moment ago, or this
   * server has only just taken over. An update of the extension or of the server takes no longer.
   */
  async waitForReturn(deviceId?: string, signal?: AbortSignal): Promise<void> {
    const paired = this.o.store.read().devices.map((d) => d.deviceId);
    const meant = deviceId === undefined ? paired : paired.filter((id) => id === deviceId);
    const end = (id: string) => {
      const leftAt = this.leftAt.get(id);
      return leftAt === undefined ? this.startedAt + START_MS : leftAt + RETURN_MS;
    };
    const isBack = () => meant.some((id) => this.live.has(id));
    if (!isBack()) await this.until(isBack, Math.max(...meant.map(end)) - Date.now(), signal);
  }

  /**
   * Waits for a browser that has just connected to say which tabs it has. It may have been started again since the last
   * time, and then a number that somebody remembers is another tab's. Resolves with whether it has.
   */
  async waitForTabs(deviceId: string, signal?: AbortSignal, ms = TABS_MS): Promise<boolean> {
    await this.until(() => !this.live.has(deviceId) || this.isReady(deviceId), ms, signal);
    return this.isReady(deviceId);
  }

  /** Whether a browser is connected and has said which tabs it has. */
  isReady(deviceId: string): boolean {
    const live = this.live.get(deviceId);
    return !!live?.tabs && live.tools.length > 0;
  }

  /** The same thing for as long as a browser stays connected. After that it may be another run of it, with other tabs. */
  connection(deviceId: string): object | undefined {
    return this.live.get(deviceId);
  }

  private async until(is: () => boolean, ms: number, signal?: AbortSignal): Promise<boolean> {
    if (ms <= 0) return is();
    const late = AbortSignal.timeout(ms);
    const over = signal ? AbortSignal.any([signal, late]) : late;
    while (!is() && !over.aborted)
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          over.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        over.addEventListener("abort", wake, { once: true });
      });
    return is();
  }

  private wake() {
    for (const wake of [...this.waiters]) wake();
  }

  /** Unpairs a browser: its token stops working and a live socket is closed as unauthorized, so the extension shows it. */
  revoke(deviceId: string) {
    this.o.store.remove(deviceId);
    this.live.get(deviceId)?.ws.close(CLOSE_UNAUTHORIZED, "unpaired");
  }

  /** The browser's run, if it is connected and has said so. */
  run(deviceId: string): string | undefined {
    return this.live.get(deviceId)?.run;
  }

  /** A tab of a browser that is connected, as it was last heard of. */
  tab(deviceId: string, tabId: number): Tab | undefined {
    return this.live.get(deviceId)?.tabs?.find((t) => t.tabId === tabId);
  }

  /** Whether the browser is connected and can show what its tabs look like. Firefox cannot. */
  canLook(deviceId: string): boolean {
    return this.live.get(deviceId)?.tools.includes("browser.look") === true;
  }

  devices(): DeviceView[] {
    return this.o.store.read().devices.map((d) => {
      const l = this.live.get(d.deviceId);
      return {
        deviceId: d.deviceId,
        label: d.label,
        browser: d.browser,
        pairedAt: d.pairedAt,
        online: !!l,
        ...(l?.extensionVersion ? { extensionVersion: l.extensionVersion } : {}),
        tabs: l?.tabs ?? [],
      };
    });
  }

  // ------------------------------------------------------------------ HTTP
  private async http(req: IncomingMessage, res: ServerResponse) {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      return void res.writeHead(400).end();
    }
    // No CORS headers: the extension's service worker has host permissions and needs none, and no web page should read
    // these answers.
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(body);
    };
    const json = (status: number, body: unknown) =>
      send(status, "application/json", JSON.stringify(body));
    if (!allowedHost(req.headers.host, this.port)) return json(421, { message: "Wrong host." });
    if (req.method === "POST" && !extensionOrComputer(req.headers.origin))
      return json(403, { message: "Forbidden origin." });
    if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] ?? ""))
      return json(415, { message: "Send application/json." });
    if (req.method === "POST" && url.pathname === RPC_PATH) return this.serveRpc(req, res);
    if (req.method === "GET" && url.pathname === "/health")
      return json(200, { ok: true, online: this.live.size > 0 });
    if (req.method === "POST" && url.pathname === PAIR_PATH) {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;
        if (!isRecord(body)) throw new Error("not an object");
      } catch {
        return json(400, { message: "Invalid pairing request." });
      }
      const text = (v: unknown, fallback: string) =>
        typeof v === "string" && v.trim() ? v.trim() : fallback;
      const code = typeof body.code === "string" ? body.code : "";
      const spent = this.o.codes.consume(code);
      if (!spent)
        return json(403, {
          message: "That pairing code is wrong or expired. Ask your agent for a new one.",
        });
      const { device, token } = this.o.store.add(
        { label: text(body.label, "Chrome"), browser: text(body.browser, "chrome") },
        spent.setDefault,
      );
      this.log(`bridge: paired ${device.label} (${device.deviceId})`);
      return json(200, {
        deviceId: device.deviceId,
        token,
        serverKey: this.o.store.serverPublicJwk(),
      });
    }
    if (req.method === "GET" && (url.pathname === "/pair" || url.pathname === "/")) {
      const raw = url.searchParams.get("code");
      // Only a code chrome_connect issued and that is still open: a link with any other code offers nothing to pair.
      const code = raw && /^[A-Za-z0-9-]{4,32}$/.test(raw) && this.o.codes.has(raw) ? raw : null;
      return send(
        200,
        "text/html; charset=utf-8",
        pairPage({
          // The extension only trusts an offer for the page's own origin, so echo the host the user actually opened.
          origin: `http://${req.headers.host}`,
          code: code ? normalizeCode(code).replace(/^(.{4})/, "$1-") : null,
          distPath: this.o.distPath,
          devices: this.devices(),
        }),
      );
    }
    return json(404, { message: "Not found" });
  }

  private async serveRpc(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, body: unknown) => {
      // The proxy may have hung up (its client cancelled) while the call ran.
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers.authorization ?? "";
    const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!this.rpc || !sameSecret(given, this.rpc.secret))
      return json(401, { ok: false, error: "unauthorized" });
    let body: { name?: unknown; arguments?: unknown; sessionId?: unknown };
    try {
      body = JSON.parse(await readBody(req, MAX_RPC_BODY)) as typeof body;
    } catch {
      return json(400, { ok: false, error: "invalid body" });
    }
    if (typeof body?.name !== "string") return json(400, { ok: false, error: "name is required" });
    const args = isRecord(body.arguments) ? body.arguments : {};
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.length <= 128
        ? body.sessionId
        : undefined;
    // The proxy drops the request when its client cancels: pass that on to the browser.
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) ac.abort(new Error("cancelled"));
    });
    try {
      json(200, { ok: true, result: await this.rpc.call(body.name, args, ac.signal, sessionId) });
    } catch (e) {
      json(200, { ok: false, error: (e as Error)?.message ?? String(e) });
    }
  }

  // ------------------------------------------------------------------ WebSocket
  private attach(ws: WebSocket, req: IncomingMessage) {
    // Errors before login (an oversized frame, a reset) must not take the daemon down for every session.
    ws.on("error", () => undefined);
    const header = req.headers["sec-websocket-protocol"];
    const nonce = readSubprotocolNonce(header);
    // Only the signed handshake: a token is never sent before the server proves its key.
    if (!nonce) return ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
    this.handshake(ws, nonce);
  }

  /** Signs the extension's nonce, then waits for `auth.login {token}` before anything else is read or sent. */
  private handshake(ws: WebSocket, nonce: string) {
    let sig: string;
    try {
      sig = this.o.store.signServerHello(nonce, this.port);
    } catch {
      return ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
    }
    const timer = setTimeout(() => ws.close(CLOSE_UNAUTHORIZED, "auth timeout"), AUTH_TIMEOUT_MS);
    ws.on("close", () => clearTimeout(timer));
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "auth.hello", params: { sig } }));
    ws.once("message", (data, isBinary) => {
      clearTimeout(timer);
      let m: Record<string, unknown> | null = null;
      try {
        const parsed = isBinary ? null : (JSON.parse(data.toString()) as unknown);
        m = isRecord(parsed) ? parsed : null;
      } catch {
        m = null;
      }
      const p = m && isRecord(m.params) ? m.params : {};
      const deviceId =
        m?.method === "auth.login" && typeof p.token === "string"
          ? this.o.store.authenticate(p.token)
          : null;
      if (!deviceId) {
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: m!.id, result: { ok: true } }));
      this.admit(ws, deviceId);
    });
  }

  private admit(ws: WebSocket, deviceId: string) {
    const previous = this.live.get(deviceId);
    const me: Live = {
      ws,
      tools: [],
      extensionVersion: "",
      pending: new Map(),
      entering: new Map(),
    };
    this.live.set(deviceId, me);
    if (previous) {
      this.failPending(previous, "The browser reconnected.");
      previous.ws.close(CLOSE_REPLACED, "replaced by a newer connection");
    }
    this.log(`bridge: browser ${deviceId} connected`);
    ws.on("message", (data, isBinary) => {
      if (isBinary || this.live.get(deviceId) !== me) return;
      this.receive(deviceId, me, data.toString());
    });
    ws.on("close", () => {
      if (this.live.get(deviceId) !== me) return;
      this.live.delete(deviceId);
      this.leftAt.set(deviceId, Date.now());
      this.failPending(me, "The browser disconnected.");
      this.wake();
      this.log(`bridge: browser ${deviceId} disconnected`);
    });
  }

  private failPending(l: Live, message: string) {
    for (const resolve of l.pending.values())
      resolve({
        ok: false,
        result: { error: { code: "disconnected", message } },
        truncated: false,
      });
    l.pending.clear();
  }

  private receive(deviceId: string, l: Live, frame: string) {
    let m: unknown;
    try {
      m = JSON.parse(frame);
    } catch {
      return;
    }
    if (!isRecord(m)) return;
    const id = m.id;
    const hasId = typeof id === "string" || typeof id === "number";
    const reply = (body: Record<string, unknown>) =>
      l.ws.send(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    if (typeof m.method === "string") {
      const p = isRecord(m.params) ? m.params : {};
      if (m.method === "tabs.update") {
        l.tabs = (Array.isArray(p.tabs) ? p.tabs : []).flatMap((t) => toTab(t) ?? []);
        if (typeof p.run === "string") l.run = p.run;
        if (this.live.get(deviceId) === l) this.onTabs?.(deviceId);
        this.wake();
        return;
      }
      if (m.method === "tool.enter") {
        // The extension of 1.5.0 tells only of another tab, and not of the step.
        const step = Number.isInteger(p.step) ? (p.step as number) : undefined;
        if (Number.isInteger(p.tab)) l.entering.get(String(p.call_id))?.(p.tab as number, step);
        return;
      }
      if (!hasId) return;
      if (m.method === "node.register") {
        const text = (v: unknown, max: number) =>
          typeof v === "string" && v ? v.slice(0, max) : undefined;
        const label = text(p.label, 120);
        const browser = text(p.browser, 32);
        l.extensionVersion = text(p.extensionVersion, 32) ?? "";
        l.tools = Array.isArray(p.tools)
          ? p.tools.filter((t): t is string => typeof t === "string")
          : [];
        this.o.store.update(deviceId, {
          ...(label ? { label } : {}),
          ...(browser ? { browser } : {}),
        });
        reply({ result: { ok: true } });
        this.wake();
        return;
      }
      if (m.method === "node.ping") return reply({ result: { ok: true } });
      if (m.method === "node.unpair") {
        // The user disconnected in the extension: the token must stop working here too, not only be forgotten there.
        reply({ result: { ok: true } });
        this.revoke(deviceId);
        return;
      }
      return reply({ error: { code: -32601, message: `Unknown method ${m.method}` } });
    }
    if (typeof id !== "number") return;
    const resolve = l.pending.get(id);
    if (!resolve) return;
    l.pending.delete(id);
    if (isRecord(m.error)) {
      return resolve({
        ok: false,
        result: {
          error: {
            code: String(m.error.code ?? "rpc_error"),
            message: String(m.error.message ?? "Extension request failed."),
          },
        },
        truncated: false,
      });
    }
    const r = isRecord(m.result) ? m.result : {};
    resolve({ ok: r.ok !== false, result: r.result ?? null, truncated: r.truncated === true });
  }

  /**
   * Runs one extension tool. Resolves with the extension's outcome (ok or not); rejects only on timeout / offline. `onEnter`:
   * a step of it starts, after the first.
   */
  invoke(
    deviceId: string,
    tool: string,
    args: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
    onEnter?: OnEnter,
  ): Promise<ToolOutcome> {
    const l = this.live.get(deviceId);
    if (!l || l.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(
        new ToolCallError(
          "offline",
          "That browser is offline. Ask the user to open Chrome with the Vixi extension.",
        ),
      );
    const rpcId = ++this.nextId;
    const callId = randomUUID();
    const timeoutS = Math.min(MAX_TIMEOUT_S, Math.max(1, Math.ceil(timeoutMs / 1000)));
    if (signal?.aborted)
      return Promise.reject(new ToolCallError("cancelled", `${tool} was cancelled.`));
    return new Promise<ToolOutcome>((resolve, reject) => {
      const stop = (e: ToolCallError) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        l.entering.delete(callId);
        if (!l.pending.delete(rpcId)) return;
        if (l.ws.readyState === WebSocket.OPEN)
          l.ws.send(
            JSON.stringify({ jsonrpc: "2.0", method: "tool.cancel", params: { call_id: callId } }),
          );
        reject(e);
      };
      const onAbort = () => stop(new ToolCallError("cancelled", `${tool} was cancelled.`));
      const timer = setTimeout(
        () => stop(new ToolCallError("timeout", `${tool} timed out after ${timeoutS}s.`)),
        timeoutS * 1000 + GRACE_MS,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      if (onEnter) l.entering.set(callId, onEnter);
      l.pending.set(rpcId, (o) => {
        clearTimeout(timer);
        l.entering.delete(callId);
        signal?.removeEventListener("abort", onAbort);
        // Eagerly keep the cached tab list accurate before the 300 ms debounced tabs.update arrives.
        const closed = (args as { tab?: unknown } | null)?.tab;
        if (tool === "browser.close" && o.ok && closed != null) {
          l.tabs = l.tabs?.filter((t) => String(t.tabId) !== String(closed));
        } else if (tool === "browser.open" && o.ok && isRecord(o.result)) {
          const openedId = Number(o.result.tab);
          if (Number.isInteger(openedId) && l.tabs?.every((t) => t.tabId !== openedId)) {
            l.tabs = [
              ...l.tabs,
              {
                tabId: openedId,
                title: typeof o.result.title === "string" ? o.result.title : "",
                url: typeof o.result.url === "string" ? redactUrl(o.result.url) : "",
                active: (args as { foreground?: unknown } | null)?.foreground === true,
                agent: true,
                work: "on",
              },
            ];
          }
        }
        resolve(o);
      });
      l.ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId,
          method: "tool.invoke",
          params: { call_id: callId, tool, args: args ?? {}, timeout_s: timeoutS },
        }),
      );
    });
  }
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
