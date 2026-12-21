import { describe, expect, it } from "vitest";
import { redactUrl, redactUrlFields } from "../src/shared/redact";

describe("redactUrl", () => {
  it("hides OAuth codes and state but keeps the rest of the address", () => {
    const out = redactUrl("http://localhost:1455/auth/callback?code=ac.1.AAG5&scope=openid&state=1718a6");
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
    expect(redactUrl("https://example.com/a?q=shoes#top")).toBe("https://example.com/a?q=shoes#top");
    expect(redactUrl(`https://example.com/${"a".repeat(600)}`)).toHaveLength(501);
  });

  it("redacts the query of a hash route", () => {
    expect(redactUrl("https://app.test/#/callback?code=abc&next=home")).toBe(
      "https://app.test/#/callback?code=[redacted]&next=home",
    );
    // A later `?` inside a parameter's value is not a route.
    expect(redactUrl("https://app.test/#access_token=eyJsecret&next=/app?tab=1")).not.toContain("eyJsecret");
  });
});

describe("redactUrlFields", () => {
  it("scrubs every URL-valued field however deep, and leaves other text alone", () => {
    const out = redactUrlFields({
      url: "https://a.test/?token=t1",
      text: "https://a.test/?token=kept-as-page-text",
      opened: [{ tab: "3", url: "https://b.test/cb?code=c2" }],
      frame: { finalUrl: "https://c.test/?sig=s3", href: "https://d.test/#access_token=x" },
    });
    expect(JSON.stringify(out)).not.toMatch(/t1|c2|s3|=x/);
    expect(out.text).toContain("kept-as-page-text");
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
