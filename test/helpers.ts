// Test helpers: a scripted fetch and a fake WebSocket.
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { serverHelloText } from "../src/mcp/store";

/** A server identity for fakes: its public JWK (what pairing pins) and a signer for `auth.hello`. */
const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
export const TEST_SERVER_KEY = (({ kty, crv, x, y }) => ({ kty, crv, x, y }))(
  pair.publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string },
);
const signHello = (nonce: string, port: number, key: KeyObject) =>
  sign("sha256", Buffer.from(serverHelloText(nonce, port)), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");

export interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface Reply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
}
export type Handler = (c: Call) => Reply | Promise<Reply>;

export function fakeFetch(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call = { method, url, body, headers };
    calls.push(call);
    const path = new URL(url).pathname;
    const h =
      routes[`${method} ${path}`] ??
      Object.entries(routes).find(
        ([k]) => k.endsWith("*") && `${method} ${path}`.startsWith(k.slice(0, -1)),
      )?.[1];
    if (!h)
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: `${method} ${path}` } }),
        { status: 404 },
      );
    const r = await h(call);
    const status = r.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(r.json ?? {}), {
      status,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fetch: f, calls };
}

export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static autoOpen = true;
  readyState = 0;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closedWith: { code: number; reason: string } | null = null;

  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.autoOpen) queueMicrotask(() => this.open());
  }

  static reset() {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoOpen = true;
    FakeWebSocket.handshake = true;
    FakeWebSocket.squatter = false;
  }

  static last(): FakeWebSocket {
    const w = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    if (!w) throw new Error("no socket");
    return w;
  }

  /** Plays the server's side of the signed handshake; off to script it by hand. */
  static handshake = true;
  /** Sign the next hellos with a key other than the pinned one (a squatter on the port). */
  static squatter = false;

  open() {
    this.readyState = 1;
    this.onopen?.();
    const nonce = Array.isArray(this.protocols)
      ? this.protocols[1]?.replace(/^n\./, "")
      : undefined;
    const { port, protocol } = new URL(this.url);
    const key = (FakeWebSocket.squatter ? other : pair).privateKey;
    if (FakeWebSocket.handshake && nonce)
      this.receive({
        jsonrpc: "2.0",
        method: "auth.hello",
        params: { sig: signHello(nonce, Number(port) || (protocol === "wss:" ? 443 : 80), key) },
      });
  }

  send(s: string) {
    const m = JSON.parse(s) as { id?: unknown; method?: unknown };
    // The login is the handshake's, not traffic a test asserts on.
    if (FakeWebSocket.handshake && m.method === "auth.login")
      return void queueMicrotask(() =>
        this.receive({ jsonrpc: "2.0", id: m.id, result: { ok: true } }),
      );
    this.sent.push(m);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.closedWith = { code, reason };
    this.serverClose(code, reason);
  }

  /** The server closes the socket. */
  serverClose(code: number, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }

  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  rpcs(): Array<Record<string, unknown>> {
    return this.sent as Array<Record<string, unknown>>;
  }
}

export const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
