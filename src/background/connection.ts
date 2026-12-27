// One WebSocket session to the Vixi server (`/ws/browser-extension`). Plain JSON-RPC 2.0 frames: node.register on open, a
// node.ping heartbeat, request serving (dispatcher.ts), rate limit.
//
// Authentication. The socket opens with ["vixi-browser-2", "n.<nonce>"]; the server must answer `auth.hello` with a
// signature over that nonce, checked against the key pinned at pairing, before the token is sent (`auth.login`) or any
// request is served, so a process squatting the port learns nothing and controls nothing.
import type { Dispatcher } from "./dispatcher";

export const HEARTBEAT_MS = 20_000;
export const MAX_MSGS_PER_S = 40;
export const MAX_FRAME_BYTES = 8_000_000; // bytes on the wire, so UTF-8, not string length; the server takes twice that
/** Close code we report when the socket went quiet (no pong for two beats): a half-open connection. */
export const CLOSE_NO_PONG = 4900;

const utf8 = new TextEncoder();
/** UTF-8 size of a string; only encodes when the answer is not already clear from its length. */
export function tooBig(s: string, max = MAX_FRAME_BYTES): boolean {
  if (s.length > max) return true;
  if (s.length * 3 <= max) return false;
  return utf8.encode(s).length > max;
}

export type WsCtor = new (url: string, protocols?: string | string[]) => WebSocket;

export const WS_SUBPROTOCOL_V2 = "vixi-browser-2";
/** Close code we use when the server could not prove it is the one we paired with. */
export const CLOSE_BAD_SERVER = 4901;
const AUTH_TIMEOUT_MS = 10_000;

/** The text the server signs (src/mcp/store.ts serverHelloText). */
const helloText = (nonce: string, port: number) => `vixi-chrome server hello ${nonce} port ${port}`;

export interface ServerKey {
  kty: string;
  crv: string;
  x: string;
  y: string;
}

export const isServerKey = (v: unknown): v is ServerKey => {
  const k = v as ServerKey;
  return (
    !!k && k.kty === "EC" && k.crv === "P-256" && typeof k.x === "string" && typeof k.y === "string"
  );
};

const portOf = (wsUrl: string) => {
  const u = new URL(wsUrl);
  return Number(u.port) || (u.protocol === "wss:" ? 443 : 80);
};

export const sameKey = (a: ServerKey, b: ServerKey) => a.x === b.x && a.y === b.y;

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/**
 * `port` is the one this extension connected to. The daemon signs only its own, so a program squatting an old port cannot
 * pass the nonce on to a daemon running elsewhere and use its signature.
 */
export async function verifyServerHello(
  key: ServerKey,
  nonce: string,
  port: number,
  sig: unknown,
): Promise<boolean> {
  if (typeof sig !== "string") return false;
  try {
    const pub = await crypto.subtle.importKey(
      "jwk",
      { kty: key.kty, crv: key.crv, x: key.x, y: key.y, ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      fromB64url(sig),
      new TextEncoder().encode(helloText(nonce, port)),
    );
  } catch {
    return false;
  }
}

export interface ConnectionEvents {
  onOpen?(): void;
  onRegistered?(result: unknown): void;
  onRegisterFailed?(code: unknown, message: string): void;
  /** The server did not prove the pinned identity: nothing was sent to it. */
  onServerRejected?(): void;
}

export interface CloseInfo {
  code: number;
  reason: string;
  opened: boolean;
}

export class RpcRemoteError extends Error {
  constructor(
    public code: unknown,
    message: string,
  ) {
    super(`${String(code)}: ${message}`);
  }
}

type Json = Record<string, unknown>;

export class Connection {
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<CloseInfo>;
  registered = false;
  openedAt = 0;

  private queue: string[] = [];
  private sentAt: number[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private pending = new Map<
    string,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private ids = 1;
  private didOpen = false;
  private isClosed = false;
  private lastInbound = 0;
  private lastPingAt = 0;
  private missedPongs = 0;
  private finish!: (info: CloseInfo) => void;

  /** False until the server has signed our nonce; a close code from an unproven server means nothing. */
  verified = false;
  private nonce = "";
  /** Verified and logged in: `opened` resolved. */
  private ready = false;

  constructor(
    url: string,
    private auth: { token: string; serverKey: ServerKey },
    private dispatcher: Dispatcher,
    private registerParams: () => Json,
    private ev: ConnectionEvents = {},
    Ws: WsCtor = WebSocket,
    private heartbeatMs = HEARTBEAT_MS,
    private maxPerSec = MAX_MSGS_PER_S,
  ) {
    this.nonce = b64url(crypto.getRandomValues(new Uint8Array(24)));
    this.ws = new Ws(url, [WS_SUBPROTOCOL_V2, `n.${this.nonce}`]);
    let openResolve!: () => void;
    let openReject!: (e: Error) => void;
    this.opened = new Promise<void>((res, rej) => {
      openResolve = res;
      openReject = rej;
    });
    this.opened.catch(() => {});
    this.closed = new Promise<CloseInfo>((resolve) => {
      this.finish = (info) => {
        if (this.isClosed) return;
        this.teardown();
        // Until the handshake is done the socket is not open for us: a close before then must settle `opened`.
        if (!this.ready) openReject(new Error(`socket closed before opening (${info.code})`));
        resolve(info);
      };
      this.ws.onopen = () => {
        if (this.isClosed) return;
        this.didOpen = true;
        this.openedAt = this.lastInbound = Date.now();
        this.heartbeat = setInterval(() => this.beat(), this.heartbeatMs);
        this.authOpen = () => {
          this.ready = true;
          this.ev.onOpen?.();
          void this.register();
          openResolve();
        };
        this.authTimer = setTimeout(() => this.rejectServer("no server hello"), AUTH_TIMEOUT_MS);
      };
      this.ws.onmessage = (m: MessageEvent) => {
        if (this.isClosed) return;
        this.lastInbound = Date.now();
        if (typeof m.data !== "string") return;
        let f: unknown;
        try {
          f = JSON.parse(m.data);
        } catch {
          return;
        }
        if (!this.verified) void this.onHello(f as Json);
        else this.onFrame(f as Json);
      };
      this.ws.onerror = () => {
        /* the close event follows */
      };
      this.ws.onclose = (e: CloseEvent) =>
        this.finish({ code: e.code, reason: e.reason, opened: this.didOpen });
    });
  }

  get isOpen(): boolean {
    return this.ready && !this.isClosed;
  }

  private authOpen: (() => void) | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private helloSeen = false;

  /** The first frame of a pinned-key socket: the server's signature over our nonce. Then (only then) the token. */
  private async onHello(f: Json) {
    if (this.helloSeen) return;
    this.helloSeen = true;
    const params = (f.params ?? {}) as Json;
    const ok =
      f.method === "auth.hello" &&
      (await verifyServerHello(this.auth.serverKey, this.nonce, portOf(this.ws.url), params.sig));
    if (this.isClosed) return;
    if (!ok) return this.rejectServer("server identity mismatch");
    if (this.authTimer) clearTimeout(this.authTimer);
    this.verified = true;
    try {
      await this.request("auth.login", { token: this.auth.token });
    } catch {
      // Refused (the server closes the socket) or no answer: never sit half-open.
      if (!this.isClosed) this.abandon(CLOSE_NO_PONG, "login failed");
      return;
    }
    this.authOpen?.();
  }

  private rejectServer(reason: string) {
    this.ev.onServerRejected?.();
    this.abandon(CLOSE_BAD_SERVER, reason);
  }

  close(code = 1000, reason = "bye") {
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  private teardown() {
    this.isClosed = true;
    if (this.authTimer) clearTimeout(this.authTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.heartbeat = null;
    this.flushTimer = null;
    this.queue = [];
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("disconnected"));
    }
    this.pending.clear();
  }

  // ------------------------------------------------------------------ sending (rate limited)
  sendFrame(frame: Json) {
    if (this.isClosed) return;
    let s = JSON.stringify(frame);
    if (tooBig(s)) s = shrink(frame) ?? s;
    this.queue.push(s);
    this.flush();
  }

  private flush() {
    if (this.flushTimer || this.isClosed) return;
    while (this.queue.length) {
      const now = Date.now();
      this.sentAt = this.sentAt.filter((t) => now - t < 1000);
      if (this.sentAt.length >= this.maxPerSec) {
        this.flushTimer = setTimeout(
          () => {
            this.flushTimer = null;
            this.flush();
          },
          1000 - (now - this.sentAt[0]!) + 5,
        );
        return;
      }
      const s = this.queue.shift()!;
      this.sentAt.push(now);
      try {
        this.ws.send(s);
      } catch {
        /* socket closing; the close handler cleans up */
      }
    }
  }

  sendRpc(body: Json) {
    this.sendFrame(body);
  }

  notify(method: string, params: unknown) {
    this.sendRpc({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: Json, timeoutMs = 15_000): Promise<unknown> {
    const id = `b${this.ids++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendRpc({ jsonrpc: "2.0", id, method, params });
    });
  }

  // ------------------------------------------------------------------ receiving
  onFrame(b: Json) {
    if (typeof b.method === "string") {
      void this.serve(b);
      return;
    }
    const id = b.id;
    const p = typeof id === "string" ? this.pending.get(id) : undefined;
    if (!p) return;
    this.pending.delete(id as string);
    clearTimeout(p.timer);
    if (b.error) {
      const e = b.error as { code?: unknown; message?: string };
      p.reject(new RpcRemoteError(e.code, e.message ?? ""));
    } else p.resolve(b.result);
  }

  private async serve(msg: Json) {
    const resp = await this.dispatcher.handle(msg);
    if (resp && !this.isClosed) this.sendRpc(resp);
  }

  private registering: Promise<boolean> | null = null;

  register(): Promise<boolean> {
    if (this.registering) return this.registering;
    const mine: Promise<boolean> = (async () => {
      try {
        const res = await this.request("node.register", this.registerParams());
        this.registered = true;
        this.ev.onRegistered?.(res);
        return true;
      } catch (e) {
        const err = e as RpcRemoteError;
        this.ev.onRegisterFailed?.(err.code ?? null, err.message);
        if (!this.isClosed)
          setTimeout(() => {
            if (!this.registered && !this.isClosed) void this.register();
          }, 5000);
        return false;
      }
    })().finally(() => {
      if (this.registering === mine) this.registering = null;
    });
    this.registering = mine;
    return mine;
  }

  /** Any answer (even method-not-found) counts as a pong: liveness is "something came back". */
  private ping() {
    this.request("node.ping", {}, this.heartbeatMs).catch(() => undefined);
  }

  /** Gives up on this socket now (the close handshake of a dead line can take minutes). */
  abandon(code: number, reason: string) {
    this.close(code, reason);
    this.finish({ code, reason, opened: this.didOpen });
  }

  /**
   * After a wake or a network change: is the line alive? Ping now; if the ping is not answered within `ms`, drop the socket so
   * the owner reconnects at once instead of after two missed heartbeats (up to 40 s).
   */
  async probe(ms = 4000): Promise<boolean> {
    if (!this.isOpen) return false;
    try {
      await this.request("node.ping", {}, ms);
      return true;
    } catch (e) {
      if (e instanceof RpcRemoteError) return true; // any answer is a pong
      if (!this.isClosed) this.abandon(CLOSE_NO_PONG, "no pong after wake");
      return false;
    }
  }

  private beat() {
    if (!this.verified) return;
    // Half-open sockets never fire `close`: two beats with nothing inbound means the line is dead.
    this.missedPongs =
      this.lastPingAt && this.lastInbound < this.lastPingAt ? this.missedPongs + 1 : 0;
    if (this.missedPongs >= 2) {
      this.abandon(CLOSE_NO_PONG, "no pong");
      return;
    }
    this.ping();
    this.lastPingAt = Date.now();
    // Gecko suspends MV3 event pages after ~30 s even with an open WebSocket; a cheap extension API call resets its idle timer.
    const isGecko =
      typeof (globalThis as { browser?: { runtime?: { getBrowserInfo?: unknown } } }).browser
        ?.runtime?.getBrowserInfo === "function";
    if (
      isGecko &&
      typeof chrome !== "undefined" &&
      typeof chrome.runtime?.getPlatformInfo === "function"
    ) {
      void Promise.resolve(chrome.runtime.getPlatformInfo()).catch(() => undefined);
    }
  }
}

/** A tool result too big for one frame becomes an error result (screenshots are already capped well below). */
function shrink(frame: Json): string | null {
  const body = frame;
  const r = body?.result as Json | undefined;
  const params = body?.params as Json | undefined;
  const target =
    r && typeof r === "object" && "call_id" in r
      ? r
      : params && "call_id" in params
        ? params
        : null;
  if (!target) return null;
  // Not "invalid", as for a call that was refused: this one was carried out.
  const error = {
    code: "too_large",
    message: "the result is larger than 8 MB; ask for less (max_chars) or a smaller screenshot",
  };
  const small = { ...target, ok: false, truncated: false, result: { error } };
  return JSON.stringify({ ...frame, [target === r ? "result" : "params"]: small });
}
