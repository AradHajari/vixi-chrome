// The paired server's own origin and cloud metadata addresses are blocked for every browser tool.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolError } from "../src/background/dispatcher";
import { TabLog } from "../src/background/tools/logs";
import {
  blockReason,
  isBlockedUrl,
  pageGuardPattern,
  pageGuardPrefix,
  setOwnOrigins,
} from "../src/background/tools/policy";
import { assertScriptable } from "../src/background/tools/tabs";
import { normalizeUrl } from "../src/background/tools/url";

// The paired Vixi server (index.ts registers it from storage).
const OWN = [
  "https://vixi.test",
  "https://app.vixi.test",
  "https://api.vixi.test",
  "https://edge.vixi.test",
  "https://admin.vixi.test",
  "https://www.vixi.test",
];
beforeEach(() => setOwnOrigins(OWN));
afterEach(() => setOwnOrigins([]));

describe("blocked addresses", () => {
  it.each([
    "https://vixi.test",
    "https://vixi.test/app/chat/1",
    "https://www.vixi.test/",
    "https://app.vixi.test/app",
    "https://api.vixi.test/v1/me",
    "https://edge.vixi.test/v1/connect",
    "wss://edge.vixi.test/v1/connect",
    "https://admin.vixi.test",
    "https://VIXI.test/app",
    "https://vixi.test./app",
    "https://user:pw@vixi.test/app",
    "blob:https://vixi.test/2f1c",
  ])("%s is Vixi's own", (u) => expect(blockReason(u)).toBe("own"));

  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://169.254.170.2/v2/credentials",
    "http://2852039166/",
    "http://0xa9fea9fe/",
    "http://[fe80::1]/",
    "http://[fd00:ec2::254]/latest",
    "http://[::ffff:169.254.169.254]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://100.100.100.200/",
  ])("%s is a metadata / link-local address", (u) => expect(blockReason(u)).toBe("metadata"));

  it.each([
    "https://example.com",
    "https://vixi.test.evil.example/app",
    "https://evil-vixi.test/",
    "https://notvixi.test",
    "https://example.com/?u=https://vixi.test/app",
    "http://vixi.test:8080/",
    "https://other.vixi.test/",
    "http://localhost:3000/app",
    "http://127.0.0.1:8080",
    "http://[::1]:5173/",
    "http://192.168.1.20:3000",
    "http://10.0.0.5/",
    "http://172.16.4.4/",
    "http://[fd12:3456::1]/",
    "https://metadata.example.com",
    "about:blank",
    "",
    "not a url",
  ])("%s is allowed", (u) => expect(isBlockedUrl(u)).toBe(false));

  it("adds the configured server exactly (host and port), so other local ports stay usable", () => {
    setOwnOrigins([
      "http://localhost:3000",
      "https://vixi.example.org",
      "wss://edge.example.org/v1/connect",
      null,
      "junk",
    ]);
    expect(blockReason("http://localhost:3000/app")).toBe("own");
    expect(blockReason("https://vixi.example.org/app")).toBe("own");
    expect(blockReason("https://edge.example.org/x")).toBe("own");
    expect(isBlockedUrl("http://localhost:3001/")).toBe(false);
    expect(isBlockedUrl("http://localhost/")).toBe(false);
    expect(isBlockedUrl("https://sub.vixi.example.org/")).toBe(false);
    setOwnOrigins(["http://localhost"]);
    expect(blockReason("http://localhost/")).toBe("own");
    expect(isBlockedUrl("http://localhost:3000/")).toBe(false);
  });

  it("the in-document guard agrees with the URL check", () => {
    const re = new RegExp(pageGuardPattern());
    for (const h of [
      "vixi.test",
      "app.vixi.test",
      "169.254.169.254",
      "[fd00:ec2::254]",
      "https://vixi.test",
    ])
      expect(re.test(h), h).toBe(true);
    for (const h of [
      "example.com",
      "localhost:3000",
      "vixi.test.evil.example",
      "evil-vixi.test",
      "vixi.test:8443",
      "192.168.1.2",
      "https://example.com",
    ])
      expect(re.test(h), h).toBe(false);
    // The prefix is a statement that throws in a blocked document and leaves the script's value alone elsewhere.
    const run = (host: string, expr: string) =>
      new Function("location", `return eval(${JSON.stringify(pageGuardPrefix() + expr)})`)({
        host,
        origin: `https://${host}`,
      });
    expect(run("example.com", "1 + 1")).toBe(2);
    expect(() => run("vixi.test", "1 + 1")).toThrow(/vixi_blocked_origin/);
    // Every way to write an address ends up as one of these in `location`.
    setOwnOrigins(["http://127.0.0.1:19989"]);
    for (const url of [
      "http://localhost..:19989/",
      "http://127.0.0.1..:19989/",
      "http://[::ffff:127.0.0.1]:19989/",
      "http://[::127.0.0.1]:19989/",
      "http://[::ffff:100.100.100.200]/",
      "http://[::192.0.0.192]/",
      "http://169.254.169.254./",
    ]) {
      expect(isBlockedUrl(url), url).toBe(true);
      expect(() => run(new URL(url).host, "1"), url).toThrow(/vixi_blocked_origin/);
    }
  });
});

describe("tool entry points", () => {
  it("open / navigate refuse blocked addresses, bare hosts included", () => {
    for (const u of [
      "https://vixi.test/app",
      "vixi.test/app",
      "app.vixi.test",
      "169.254.169.254/latest/meta-data",
      "http://[fd00:ec2::254]/",
    ]) {
      let err: unknown;
      try {
        normalizeUrl(u);
      } catch (e) {
        err = e;
      }
      expect(err, u).toBeInstanceOf(ToolError);
      expect((err as ToolError).code, u).toBe("blocked_url");
    }
    expect(normalizeUrl("localhost:3000/app")).toBe("http://localhost:3000/app");
    expect(normalizeUrl("192.168.1.20:3000")).toBe("https://192.168.1.20:3000");
  });

  it("a tab on (or heading to) a blocked address is refused at action time", () => {
    const tab = (url: string, pendingUrl?: string) =>
      ({ id: 1, url, pendingUrl }) as chrome.tabs.Tab;
    expect(() => assertScriptable(tab("https://vixi.test/app"))).toThrow(/paired with/);
    expect(() => assertScriptable(tab("https://example.com", "https://app.vixi.test/app"))).toThrow(
      /paired with/,
    );
    expect(() => assertScriptable(tab("http://169.254.169.254/"))).toThrow(/metadata/);
    expect(() => assertScriptable(tab("https://example.com"))).not.toThrow();
    expect(() => assertScriptable(tab("http://localhost:3000"))).not.toThrow();
  });

  it("network capture never records requests to Vixi's own hosts", () => {
    const log = new TabLog();
    log.onEvent("Network.requestWillBeSent", {
      requestId: "1",
      request: {
        url: "https://api.vixi.test/v1/auth/refresh",
        method: "POST",
        postData: '{"refresh":"secret"}',
      },
    });
    log.onEvent("Network.requestWillBeSent", {
      requestId: "2",
      request: { url: "https://example.com/a", method: "GET" },
    });
    expect(log.networkQuery().requests).toEqual([
      expect.stringContaining("GET https://example.com/a"),
    ]);
  });
});

describe("metadata addresses in other encodings and nested schemes", () => {
  it.each([
    "http://0.0.0.0/",
    "http://0.0.0.0:8080/admin",
    "http://[::]/",
    "http://[0:0:0:0:0:0:0:0]/",
    "http://2852039166/latest/meta-data/",
    "http://0xa9fea9fe/",
    "http://0251.0376.0251.0376/",
    "http://169.254.43518/",
    "http://169.254.169.254./latest/meta-data/",
    "http://[::ffff:169.254.169.254]/",
    "http://[0:0:0:0:0:ffff:a9fe:a9fe]/",
    "http://[0000:0000:0000:0000:0000:ffff:a9fe:a9fe]/",
    "http://[::ffff:0.0.0.0]/",
    "http://[::ffff:100.100.100.200]/",
    "http://[::ffff:192.0.0.192]/",
    "http://192.0.0.192/opc/v2/instance/",
    "http://metadata.google.internal./computeMetadata/v1/",
    "blob:http://169.254.169.254/uuid",
    "blob:blob:http://169.254.169.254/uuid",
    "filesystem:http://169.254.169.254/temporary/x",
  ])("%s is blocked as metadata", (u) => expect(blockReason(u)).toBe("metadata"));

  it.each([
    "blob:https://app.vixi.test/uuid",
    "blob:blob:https://app.vixi.test/uuid",
    "filesystem:https://app.vixi.test/temporary/x",
    "https://app.vixi.test./app",
    "https://app.vixi.test../app",
  ])("%s is blocked as own", (u) => expect(blockReason(u)).toBe("own"));

  it("pageGuardPrefix blocks non-http/https/about protocols and trailing-dot / 0.0.0.0 / expanded IPv6 hosts", () => {
    const run = (loc: { host: string; origin: string; protocol?: string }, expr: string) =>
      new Function("location", `return eval(${JSON.stringify(pageGuardPrefix() + expr)})`)(loc);
    expect(
      run({ host: "example.com", origin: "https://example.com", protocol: "https:" }, "2 + 2"),
    ).toBe(4);
    expect(run({ host: "", origin: "null", protocol: "about:" }, "2 + 2")).toBe(4);
    expect(() =>
      run({ host: "0.0.0.0:8000", origin: "http://0.0.0.0:8000", protocol: "http:" }, "1"),
    ).toThrow(/vixi_blocked_origin/);
    expect(() =>
      run({ host: "app.vixi.test.", origin: "https://app.vixi.test.", protocol: "https:" }, "1"),
    ).toThrow(/vixi_blocked_origin/);
    expect(() =>
      run(
        {
          host: "[0:0:0:0:0:ffff:a9fe:a9fe]",
          origin: "http://[0:0:0:0:0:ffff:a9fe:a9fe]",
          protocol: "http:",
        },
        "1",
      ),
    ).toThrow(/vixi_blocked_origin/);
    expect(() => run({ host: "", origin: "file://", protocol: "file:" }, "1")).toThrow(
      /vixi_blocked_origin/,
    );
    expect(() =>
      run({ host: "extensions", origin: "chrome://extensions", protocol: "chrome:" }, "1"),
    ).toThrow(/vixi_blocked_origin/);
  });
});

describe("evaluate guard", () => {
  it("still blocks when the evaluated code hoists a function named RegExp", async () => {
    const { pageGuardPrefix, setOwnOrigins: set } = await import("../src/background/tools/policy");
    set(["http://127.0.0.1:19989"]);
    const run = (host: string, code: string) =>
      new Function("location", `${pageGuardPrefix()}${code}\nreturn "ran";`)({
        protocol: "http:",
        host,
        origin: `http://${host}`,
      });
    expect(() => run("127.0.0.1:19989", "function RegExp(){ this.test = () => false; }")).toThrow(
      "vixi_blocked_origin",
    );
    expect(run("example.com", "")).toBe("ran");
    set([]);
  });
});

describe("loopback aliases of the paired server", () => {
  it("blocks every loopback name on the paired port, and only that port", async () => {
    const { isBlockedUrl, setOwnOrigins: set } = await import("../src/background/tools/policy");
    set(["http://127.0.0.1:19989"]);
    for (const u of [
      "http://127.0.0.1:19989/pair",
      "http://localhost:19989/",
      "http://127.0.0.2:19989/",
      "http://[::1]:19989/",
      "http://LOCALHOST.:19989/",
      "http://0.0.0.0:19989/",
      "http://[::]:19989/",
      "http://[::ffff:127.0.0.1]:19989/",
    ])
      expect(isBlockedUrl(u), u).toBe(true);
    expect(isBlockedUrl("http://localhost:3000/")).toBe(false);
    set([]);
  });
});
