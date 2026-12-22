// TST-SWP-072 / TST-ext-p2-006: which addresses browser.open / browser.navigate accept.
import { describe, expect, it } from "vitest";
import { ToolError } from "../src/background/dispatcher";
import { normalizeUrl } from "../src/background/tools/url";

describe("normalizeUrl", () => {
  it("keeps http(s) and adds https to a bare host", () => {
    expect(normalizeUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(normalizeUrl("HTTP://example.com")).toBe("HTTP://example.com");
    expect(normalizeUrl(" example.com/path ")).toBe("https://example.com/path");
    expect(normalizeUrl("example.com:8080/x")).toBe("https://example.com:8080/x");
  });
  it("real local addresses get plain http; look-alikes do not", () => {
    for (const u of [
      "localhost",
      "localhost:3000/app",
      "127.0.0.1:8080",
      "127.0.0.1",
      "[::1]:3000/x",
      "localhost/?q=1",
    ])
      expect(normalizeUrl(u), u).toBe(`http://${u}`);
    for (const u of [
      "localhost.evil.com",
      "127.0.0.1.evil.com",
      "localhostfoo.com",
      "127example.com",
    ])
      expect(normalizeUrl(u), u).toBe(`https://${u}`);
  });
  it("refuses every other scheme", () => {
    for (const u of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abc/x.html",
      "data:text/html,<script>1</script>",
      "blob:https://x/1",
      "ftp://x.test/a",
      "view-source:https://x.test",
    ]) {
      expect(() => normalizeUrl(u), u).toThrow(ToolError);
    }
    expect(() => normalizeUrl("")).toThrow(/url is required/);
    expect(normalizeUrl("about:blank")).toBe("about:blank");
  });
});
