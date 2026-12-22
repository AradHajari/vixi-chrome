// Where browser.open / browser.navigate may go. Pure, so it is unit-tested without a browser.
import { ToolError } from "../dispatcher";
import { assertAllowedUrl } from "./policy";

// localhost, 127.x.y.z and [::1], optionally with a port, and then end / path / query / fragment ("localhost.evil.com" is not local).
const LOCAL = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

/**
 * A URL the agent may open: http(s) only (no file:, chrome:, data:, blob:, ftp:, javascript:, view-source: ...).
 * A bare host gets https:// (http:// for localhost), also with a port ("example.com:8080/x").
 * Throws `blocked_url` for the paired server's origin and cloud-metadata / link-local addresses.
 */
export function normalizeUrl(raw: unknown): string {
  const url = normalize(raw);
  assertAllowedUrl(url); // the paired server and metadata addresses: never (policy.ts)
  return url;
}

function normalize(raw: unknown): string {
  const s = (typeof raw === "string" ? raw : raw == null ? "" : String(raw)).trim();
  if (!s) throw new ToolError("invalid", "url is required");
  if (s.toLowerCase() === "about:blank") return s;
  if (LOCAL.test(s)) return `http://${s}`;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  if (m && !/^\d+(?:[/?#]|$)/.test(s.slice(m[0].length))) {
    // (a "host:port" is not a scheme)
    const scheme = m[1]!.toLowerCase();
    if (scheme === "http" || scheme === "https") return s;
    if (scheme === "javascript")
      throw new ToolError("invalid", "javascript: URLs are not allowed; use chrome_evaluate");
    throw new ToolError(
      "invalid",
      `${scheme}: addresses are not allowed; use an http or https address`,
    );
  }
  return `https://${s}`;
}
