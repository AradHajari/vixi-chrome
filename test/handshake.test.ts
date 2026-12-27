// The extension's socket against the real local bridge: pinned server key, token only after proof, and the HTTP / WS
// gates a web page or another local process runs into.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { Connection, type ServerKey, type WsCtor } from "../src/background/connection";
import { Dispatcher } from "../src/background/dispatcher";
import { Bridge, PAIR_PATH, WS_PATH } from "../src/mcp/bridge";
import { DeviceStore, PairingCodes } from "../src/mcp/store";

const opened: Array<{ close: () => unknown }> = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.close()));
});

async function startBridge() {
  const store = new DeviceStore(mkdtempSync(join(tmpdir(), "vixi-hs-")));
  const codes = new PairingCodes();
  const bridge = new Bridge({ store, codes, port: 0, distPath: "/x" });
  await bridge.start();
  opened.push({ close: () => bridge.close() });
  return { bridge, store, codes };
}

function http(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function pair(port: number, code: string) {
  const r = await http(
    port,
    "POST",
    PAIR_PATH,
    { "content-type": "application/json", origin: "chrome-extension://abc" },
    JSON.stringify({ code, label: "Test Chrome" }),
  );
  expect(r.status).toBe(200);
  return JSON.parse(r.body) as { deviceId: string; token: string; serverKey: ServerKey };
}

function connect(port: number, auth: { token: string; serverKey: ServerKey }) {
  const dispatcher = new Dispatcher({ tools: {} });
  const events: string[] = [];
  const conn = new Connection(
    `ws://127.0.0.1:${port}${WS_PATH}`,
    auth,
    dispatcher,
    () => ({ label: "Test Chrome" }),
    {
      onRegistered: () => events.push("registered"),
      onServerRejected: () => events.push("rejected"),
    },
    WebSocket as unknown as WsCtor,
  );
  opened.push({ close: () => conn.close() });
  return { conn, events };
}

const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("pinned server key", () => {
  it("pairs, proves the server, then logs in and registers", async () => {
    const { bridge, codes } = await startBridge();
    const { token, serverKey } = await pair(bridge.port, codes.mint().code);
    expect(serverKey).toMatchObject({ kty: "EC", crv: "P-256" });
    const { conn, events } = connect(bridge.port, { token, serverKey });
    await until(() => events.includes("registered"));
    expect(conn.verified).toBe(true);
    expect(bridge.devices()[0]?.online).toBe(true);
  });

  it("never sends the token to a process that cannot sign with the pinned key", async () => {
    const { bridge, codes } = await startBridge();
    const { token, serverKey } = await pair(bridge.port, codes.mint().code);
    await bridge.close();
    // A squatter on the port: it answers the handshake with a bogus signature and records everything it receives.
    const received: string[] = [];
    const seenProtocols: string[] = [];
    const squatter = new WebSocketServer({ port: 0, handleProtocols: (p) => [...p][0] ?? false });
    opened.push({ close: () => new Promise((r) => squatter.close(r)) });
    squatter.on("connection", (ws, req) => {
      seenProtocols.push(String(req.headers["sec-websocket-protocol"]));
      ws.on("message", (d) => received.push(d.toString()));
      ws.send(JSON.stringify({ jsonrpc: "2.0", method: "auth.hello", params: { sig: "AAAA" } }));
    });
    await new Promise((r) => squatter.once("listening", r));
    const port = (squatter.address() as { port: number }).port;
    const { conn, events } = connect(port, { token, serverKey });
    await until(() => events.includes("rejected"));
    // `opened` settles, so the extension's connect loop moves on to a retry instead of waiting forever.
    await expect(conn.opened).rejects.toThrow(/closed before opening/);
    await new Promise((r) => setTimeout(r, 50));
    expect(conn.verified).toBe(false);
    expect(seenProtocols.join(" ")).not.toContain(token);
    expect(received.join(" ")).not.toContain(token);
  });

  it("refuses a hello the real server signed for another port (a relay through a squatter)", async () => {
    const { bridge, codes, store } = await startBridge();
    const { token, serverKey } = await pair(bridge.port, codes.mint().code);
    await bridge.close();
    const moved = new Bridge({ store, codes, port: 0, distPath: "/x" });
    await moved.start();
    opened.push({ close: () => moved.close() });
    const received: string[] = [];
    const squatter = new WebSocketServer({ port: 0, handleProtocols: (p) => [...p][0] ?? false });
    opened.push({ close: () => new Promise((r) => squatter.close(r)) });
    squatter.on("connection", (ws, req) => {
      ws.on("message", (d) => received.push(d.toString()));
      const upstream = new WebSocket(
        `ws://127.0.0.1:${moved.port}${WS_PATH}`,
        String(req.headers["sec-websocket-protocol"]).split(/,\s*/),
      );
      upstream.once("message", (d) => ws.send(d.toString()));
      upstream.on("error", () => undefined);
      opened.push({ close: () => upstream.close() });
    });
    await new Promise((r) => squatter.once("listening", r));
    const { conn, events } = connect((squatter.address() as { port: number }).port, {
      token,
      serverKey,
    });
    await until(() => events.includes("rejected"));
    await expect(conn.opened).rejects.toThrow(/closed before opening/);
    expect(received.join(" ")).not.toContain(token);
  });

  it("refuses the old login with the token in the subprotocol header", async () => {
    const { bridge, codes } = await startBridge();
    const { token } = await pair(bridge.port, codes.mint().code);
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}${WS_PATH}`, ["vixi-browser", token]);
    const outcome = await new Promise<string>((r) => {
      ws.once("close", (code) => r(`close ${code}`));
      ws.once("error", (e) => r(`error ${e.message}`));
    });
    expect(outcome).toMatch(/close 4401|error/);
    expect(bridge.devices()[0]?.online).toBe(false);
  });

  it("a revoked device cannot log in, and node.unpair revokes", async () => {
    const { bridge, codes, store } = await startBridge();
    const { token, serverKey, deviceId } = await pair(bridge.port, codes.mint().code);
    const first = connect(bridge.port, { token, serverKey });
    await until(() => first.events.includes("registered"));
    await first.conn.request("node.unpair", {});
    expect(store.read().devices.find((d) => d.deviceId === deviceId)).toBeUndefined();
    const again = connect(bridge.port, { token, serverKey });
    const info = await again.conn.closed;
    expect(info.code).toBe(4401);
    expect(again.events).not.toContain("registered");
  });
});

describe("server identity key", () => {
  it("is shared by every process on the same home and never replaced by a later one", () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-key-"));
    const a = new DeviceStore(dir).serverPublicJwk();
    expect(new DeviceStore(dir).serverPublicJwk()).toEqual(a);
  });

  it("refuses to start on an unreadable key instead of making a new one", () => {
    const dir = mkdtempSync(join(tmpdir(), "vixi-key-"));
    writeFileSync(join(dir, "server-key.pem"), "not a key");
    expect(() => new DeviceStore(dir).serverPublicJwk()).toThrow();
    expect(readFileSync(join(dir, "server-key.pem"), "utf8")).toBe("not a key");
  });
});

describe("local HTTP gates", () => {
  it("survives a malformed request target, as a request and as an upgrade", async () => {
    const { bridge } = await startBridge();
    const { connect: rawConnect } = await import("node:net");
    const raw = (text: string) =>
      new Promise<string>((resolve) => {
        const sock = rawConnect(bridge.port, "127.0.0.1", () => sock.write(text));
        let got = "";
        sock.on("data", (c) => (got += c));
        sock.on("close", () => resolve(got));
        sock.on("error", () => resolve(got));
        setTimeout(() => sock.destroy(), 500);
      });
    expect(await raw(`GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\n\r\n`)).toMatch(
      /^HTTP\/1\.1 400/,
    );
    await raw(
      `GET //[ HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    expect((await http(bridge.port, "GET", "/health")).status).toBe(200);
  });

  it("answers no foreign Host (DNS rebinding) and sends no CORS headers", async () => {
    const { bridge } = await startBridge();
    const rebound = await http(bridge.port, "GET", "/health", { host: `evil.test:${bridge.port}` });
    expect(rebound.status).toBe(421);
    const ok = await http(bridge.port, "GET", "/health");
    expect(ok.status).toBe(200);
    expect(ok.headers["access-control-allow-origin"]).toBeUndefined();
    expect(JSON.parse(ok.body)).toEqual({ ok: true, online: false });
  });

  it("refuses pairing from a web page origin and non-JSON bodies", async () => {
    const { bridge, codes } = await startBridge();
    const code = codes.mint().code;
    const body = JSON.stringify({ code });
    const web = await http(
      bridge.port,
      "POST",
      PAIR_PATH,
      { "content-type": "application/json", origin: "https://evil.test" },
      body,
    );
    expect(web.status).toBe(403);
    const plain = await http(
      bridge.port,
      "POST",
      PAIR_PATH,
      { "content-type": "text/plain" },
      body,
    );
    expect(plain.status).toBe(415);
    // Neither attempt counted against the code.
    await pair(bridge.port, code);
  });

  it("refuses a WebSocket upgrade from a web page origin", async () => {
    const { bridge } = await startBridge();
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}${WS_PATH}`, ["vixi-browser", "x"], {
      origin: "https://evil.test",
    });
    const err = await new Promise((r) => ws.once("error", r));
    expect(String(err)).toMatch(/socket hang up|ECONNRESET|Unexpected server response/);
  });
});
