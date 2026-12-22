import { describe, expect, it } from "vitest";
import { TabLog, redactHeaders } from "../src/background/tools/logs";
import {
  clipWhole,
  redactBody,
  redactTokens,
  redactUrl,
  redactUrlFields,
} from "../src/shared/redact";

describe("redactUrl", () => {
  it("hides OAuth codes and state but keeps the rest of the address", () => {
    expect(redactUrl("https://maps.test/search?q=coffee&state=CA&pageToken=abc123")).toBe(
      "https://maps.test/search?q=coffee&state=CA&pageToken=abc123",
    );
    const out = redactUrl(
      "http://localhost:1455/auth/callback?code=ac.1.AAG5&scope=openid&state=1718a6",
    );
    expect(out).toBe(
      "http://localhost:1455/auth/callback?code=[redacted]&scope=openid&state=[redacted]",
    );
  });

  it("hides tokens in the fragment (implicit flow)", () => {
    expect(redactUrl("https://app.test/cb#access_token=abc&token_type=bearer")).toBe(
      "https://app.test/cb#access_token=[redacted]&token_type=bearer",
    );
  });

  it("hides long opaque values whatever the parameter is called, and user:password", () => {
    const out = redactUrl(`https://u:p@sso.test/ls/?login_hint=a&blob=${"x".repeat(300)}`);
    expect(out).toBe("https://sso.test/ls/?login_hint=a&blob=[redacted]");
  });

  it("leaves ordinary URLs untouched and caps very long ones", () => {
    expect(redactUrl("https://example.com/a?q=shoes#top")).toBe(
      "https://example.com/a?q=shoes#top",
    );
    expect(redactUrl(`https://example.com/${"a".repeat(600)}`)).toHaveLength(501);
  });

  it("redacts the query of a hash route", () => {
    expect(redactUrl("https://app.test/#/callback?code=abc&next=home")).toBe(
      "https://app.test/#/callback?code=[redacted]&next=home",
    );
    // A later `?` inside a parameter's value is not a route.
    expect(redactUrl("https://app.test/#access_token=eyJsecret&next=/app?tab=1")).not.toContain(
      "eyJsecret",
    );
  });
});

describe("redactUrlFields", () => {
  it("scrubs every URL-valued field however deep, and URLs inside other text", () => {
    const out = redactUrlFields({
      url: "https://a.test/?token=t1",
      text: "Go to https://a.test/?token=PAGETEXT&q=1 now",
      opened: [{ tab: "3", url: "https://b.test/cb?code=c2" }],
      frame: { finalUrl: "https://c.test/?sig=s3", href: "https://d.test/#access_token=x" },
    });
    expect(JSON.stringify(out)).not.toMatch(/t1|c2|s3|=x/);
    expect(out.text).toBe("Go to https://a.test/?token=[redacted]&q=1 now");
    const attrs = redactUrlFields({
      href: "/callback?code=SECRET1&x=1",
      action: "https://site.test/cb?token=SECRET2",
      redirectTargetUrl: "https://a.test/?sig=SECRET3",
      frame_url: "https://a.test/?jwt=SECRET4",
    });
    expect(JSON.stringify(attrs)).not.toMatch(/SECRET/);
    expect(attrs.href).toBe("/callback?code=[redacted]&x=1");
  });
});

describe("redaction of URLs and secrets outside URL fields", () => {
  it("catches token-named parameters by suffix and secrets inside an encoded redirect", () => {
    for (const k of [
      "reset_token",
      "csrf_token",
      "oauth_token",
      "api_secret",
      "private_key",
      "AWSAccessKeyId",
      "resetToken",
    ])
      expect(redactUrl(`https://a.test/r?${k}=SECRET1&page=2`), k).toBe(
        `https://a.test/r?${k}=[redacted]&page=2`,
      );
    const nested = redactUrl(
      `https://sso.test/login?next=${encodeURIComponent("https://app.test/cb?code=SECRET2&tab=1")}`,
    );
    expect(nested).not.toContain("SECRET2");
    expect(decodeURIComponent(nested)).toContain("https://app.test/cb?code=[redacted]&tab=1");
    // Ordinary parameters are left alone.
    for (const u of ["https://a.test/s?sort_key=name&keyword=tea", "https://a.test/?id=42&ref=nav"])
      expect(redactUrl(u)).toBe(u);
  });

  it("redacts link targets, iframe sources, find bits and HTML attributes, leaving prose and plain URLs", () => {
    const r = redactUrlFields({
      snapshot:
        '- link "Reset" [ref=e1] -> /auth/magic?reset_token=SECRET1\n- iframe src=https://pay.test/f?sig=SECRET2 [ref=e2]\n- link "Docs" -> https://docs.test/a?b=1#top\nWhat? x=1 and/or #3',
      matches: [{ bits: ["-> /cb?code=SECRET3"] }],
      html: '<a href="/callback?state=SECRET4&amp;x=1">a</a><img src="https://cdn.test/i.png?v=2">',
    });
    expect(JSON.stringify(r)).not.toMatch(/SECRET/);
    expect(r.snapshot).toContain("-> /auth/magic?reset_token=[redacted]");
    expect(r.snapshot).toContain("-> https://docs.test/a?b=1#top\nWhat? x=1 and/or #3");
    expect(r.html).toBe(
      '<a href="/callback?state=[redacted]&amp;x=1">a</a><img src="https://cdn.test/i.png?v=2">',
    );
  });

  it("scrubs secret JSON keys with digits, form-encoded and HTML bodies, bearer tokens and JWTs", () => {
    const body = redactBody(
      '{"oauth2_token":"SECRET1","s3_secret":"SECRET2","id":"12345"} access_token=SECRET3&expires_in=3600 ' +
        '<meta name="csrf-token" content="SECRET4"> Authorization: Bearer SECRET5abcdefghijklmnop ' +
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SECRET6",
    );
    expect(body).not.toMatch(/SECRET/);
    expect(body).toContain('"id":"12345"');
    expect(body).toContain("expires_in=3600");
  });

  it("redacts Location / Referer URLs and more auth headers in network records", () => {
    const h = redactHeaders({
      Location: "https://app.test/cb?code=SECRET1&next=/home",
      Referer: "https://app.test/magic?invite_token=SECRET2",
      "x-access-token": "SECRET3",
      "private-token": "SECRET4",
      apikey: "SECRET5",
      "x-session-id": "SECRET6",
      "content-type": "text/html",
      "access-control-allow-credentials": "true",
    })!;
    expect(JSON.stringify(h)).not.toMatch(/SECRET/);
    expect(h.Location).toBe("https://app.test/cb?code=[redacted]&next=%2Fhome");
    expect(h["content-type"]).toBe("text/html");
    expect(h["access-control-allow-credentials"]).toBe("true");
  });

  it("scrubs bearer tokens and JWTs from console messages", () => {
    const log = new TabLog(() => 0);
    log.onEvent("Runtime.consoleAPICalled", {
      type: "log",
      args: [
        {
          type: "string",
          value:
            "auth header Bearer SECRET1abcdefghijklmnop jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.SECRET2",
        },
      ],
    });
    expect(log.console[0]!.text).toBe("auth header Bearer [redacted] jwt [redacted]");
  });
});

describe("DevTools queries", () => {
  it("accepts both warn and warning, and numbers requests with the cursor since takes", () => {
    const log = new TabLog(() => 0);
    log.onEvent("Runtime.consoleAPICalled", {
      type: "warning",
      args: [{ type: "string", value: "careful" }],
    });
    expect(log.consoleQuery({ level: "warning" }).total).toBe(1);
    expect(log.consoleQuery({ level: "warn" }).total).toBe(1);
    for (const id of ["1", "2"])
      log.onEvent("Network.requestWillBeSent", {
        requestId: id,
        request: { url: `https://a.test/${id}` },
      });
    const all = log.networkQuery();
    expect(all.requests.map((r) => r.seq)).toEqual([1, 2]);
    expect(log.networkQuery({ since: all.requests[0]!.seq }).requests.map((r) => r.id)).toEqual([
      "2",
    ]);
  });
});

describe("redaction of hostile text", () => {
  it("stays fast on text built to make its patterns backtrack", () => {
    const size = 64 * 1024;
    const hostile = [
      "eyJaaaaaaaa-",
      '"token',
      "a-token-",
      '<meta name="x" ',
      "Bearer ",
      '\\\\"secret\\\\": \\\\"',
      "/?a=b",
    ];
    for (const unit of hostile) {
      const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const started = process.cpuUsage(); // CPU time: a busy machine does not make it slower
      redactBody(text);
      expect(process.cpuUsage(started).user / 1000, unit).toBeLessThan(1000);
    }
  });

  it("clips between words, so a secret is seen whole or not at all", () => {
    expect(clipWhole("one two three", 9)).toBe("one two ");
    expect(clipWhole("short", 9)).toBe("short");
    expect(clipWhole("x".repeat(20), 9)).toHaveLength(9);
  });

  it("hides secrets in escaped JSON, JavaScript objects and numbers, and keeps ordinary fields", () => {
    const out = redactTokens(
      `{\\"accessToken\\":\\"SECRET1\\"} {apiKey: 'SECRET2', "otp": 123456, "max_tokens": 4096}`,
    );
    expect(out).not.toMatch(/SECRET|123456/);
    expect(out).toContain('"max_tokens": 4096');
  });
});
