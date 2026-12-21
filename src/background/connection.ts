// One WebSocket session to the Vixi server (`/ws/browser-extension`). Plain JSON-RPC 2.0 frames: node.register on open, a
// node.ping heartbeat, HNP serving (hnp.ts), rate limit.
//
// Authentication. With a server key pinned at pairing (the standalone vixi-chrome server), the socket opens with
// ["vixi-browser-2", "n.<nonce>"]; the server must answer `auth.hello` with a signature over that nonce before the
// token is sent (`auth.login`) or any request is served, so a process squatting the port learns nothing and controls
// nothing. Without one (servers that predate keys) the token goes in the subprotocol header, as before.
import type { Dispatcher } from "./hnp";

export const HEARTBEAT_MS = 20_000;
export const MAX_MSGS_PER_S = 40;
export const MAX_FRAME_BYTES = 1_000_000; // bytes on the wire, so UTF-8, not string length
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

export const WS_SUBPROTOCOL = "vixi-browser";
export const WS_SUBPROTOCOL_V2 = "vixi-browser-2";
/** Close code we use when the server could not prove it is the one we paired with. */
export const CLOSE_BAD_SERVER = 4901;
const AUTH_TIMEOUT_MS = 10_000;

/** The text the server signs (src/mcp/store.ts serverHelloText). */
const helloText = (nonce: string) => `vixi-chrome server hello ${nonce}`;

export interface ServerKey {
  kty: string;
  crv: string;
  x: string;
  y: string;
}

export const isServerKey = (v: unknown): v is ServerKey => {
  const k = v as ServerKey;
  return (
    !!k &&
    k.kty === "EC" &&
    k.crv === "P-256" &&
    typeof k.x === "string" &&
    typeof k.y === "string"
  );
};

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function verifyServerHello(key: ServerKey, nonce: string, sig: unknown): Promise<boolean> {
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
      new TextEncoder().encode(helloText(nonce)),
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
  /** A served request finished after this socket had closed: the owner replays it on the next socket (Contract B). */
  onUndelivered?(request: Record<string, unknown>, response: Record<string, unknown>): void;
}

export interface CloseInfo {
  code: number;
  reason: string;
  opened: boolean;
}

export class HnpRemoteError extends Error {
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

  /** With a pinned key, false until the server has signed our nonce; a close code from an unproven server means nothing. */
  verified: boolean;
  private nonce = "";

  constructor(
    url: string,
    private auth: { token: string; serverKey?: ServerKey | undefined },
    private dispatcher: Dispatcher,
    private registerParams: () => Json,
    private ev: ConnectionEvents = {},
    Ws: WsCtor = WebSocket,
    private heartbeatMs = HEARTBEAT_MS,
    private maxPerSec = MAX_MSGS_PER_S,
  ) {
    this.verified = !auth.serverKey;
    if (auth.serverKey) {
      this.nonce = b64url(crypto.getRandomValues(new Uint8Array(24)));
      this.ws = new Ws(url, [WS_SUBPROTOCOL_V2, `n.${this.nonce}`]);
    } else this.ws = new Ws(url, [WS_SUBPROTOCOL, auth.token]);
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
        if (!this.didOpen) openReject(new Error(`socket closed before opening (${info.code})`));
        resolve(info);
      };
      this.ws.onopen = () => {
        if (this.isClosed) return;
        this.didOpen = true;
        this.openedAt = this.lastInbound = Date.now();
        this.heartbeat = setInterval(() => this.beat(), this.heartbeatMs);
        if (this.verified) {
          this.ev.onOpen?.();
          void this.register();
          openResolve();
        } else {
          this.authOpen = () => {
            this.ev.onOpen?.();
            void this.register();
            openResolve();
          };
          this.authTimer = setTimeout(
            () => this.rejectServer("no server hello"),
            AUTH_TIMEOUT_MS,
          );
        }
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
    return this.didOpen && this.verified && !this.isClosed;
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
      (await verifyServerHello(this.auth.serverKey!, this.nonce, params.sig));
    if (this.isClosed) return;
    if (!ok) return this.rejectServer("server identity mismatch");
    if (this.authTimer) clearTimeout(this.authTimer);
    this.verified = true;
    try {
      await this.request("auth.login", { token: this.auth.token });
    } catch {
      return; // the server closes the socket when it refuses the token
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
      p.reject(new HnpRemoteError(e.code, e.message ?? ""));
    } else p.resolve(b.result);
  }

  private async serve(msg: Json) {
    const resp = await this.dispatcher.handle(msg);
    if (!resp) return;
    if (this.isClosed) this.ev.onUndelivered?.(msg, resp);
    else this.sendRpc(resp);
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
        const err = e as HnpRemoteError;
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
   * After a wake or a network change: is the line alive? Ping now; if nothing at all arrives within `ms`, drop the socket so the
   * owner reconnects at once instead of after two missed heartbeats (up to 40 s).
   */
  probe(ms = 4000): Promise<boolean> {
    if (!this.isOpen) return Promise.resolve(false);
    const since = Date.now();
    this.ping();
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = setInterval(
        () => {
          if (this.isClosed) {
            clearInterval(tick);
            resolve(false);
          } else if (this.lastInbound >= since) {
            clearInterval(tick);
            resolve(true);
          } else if (Date.now() - t0 >= ms) {
            clearInterval(tick);
            this.abandon(CLOSE_NO_PONG, "no pong after wake");
            resolve(false);
          }
        },
        Math.min(100, ms),
      );
    });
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
  const copy = structuredClone(frame);
  const t = (copy.result ?? copy.params) as Json;
  t.ok = false;
  t.truncated = false;
  t.result = {
    error: {
      code: "invalid",
      message: "the result is larger than 1 MB; ask for less (max_chars) or a smaller screenshot",
    },
  };
  return JSON.stringify(copy);
}
