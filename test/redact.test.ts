import { describe, expect, it } from "vitest";
import { redactUrl } from "../src/shared/redact";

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
});
