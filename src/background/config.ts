// Settings and the server wire constants (docs/PROTOCOL.md).

export const WS_PATH = "/ws/browser-extension";
export const PAIR_PATH = "/api/browser-extension/pair";

export interface Settings {
  deviceName: string;
  allowEvaluate: boolean;
  paused: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  deviceName: "",
  allowEvaluate: true,
  paused: false,
};

export function normalizeOrigin(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  try {
    // No scheme: a loopback address almost always serves plain http (a local Vixi), anything else https.
    const bare = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(s)
      ? "http"
      : "https";
    const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `${bare}://${s}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    // The daemon listens on 127.0.0.1 only; "localhost" can resolve to ::1, where another program could be listening.
    if (u.hostname === "localhost") u.hostname = "127.0.0.1";
    return u.origin;
  } catch {
    return null;
  }
}

export function wsUrl(server: string): string {
  const u = new URL(server);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = WS_PATH;
  u.search = "";
  u.hash = "";
  return u.toString();
}

export type BrowserKind =
  "chrome" | "edge" | "brave" | "vivaldi" | "opera" | "chromium" | "zen" | "firefox" | "safari";

export interface RuntimeBrowserInfo {
  name?: string;
  zen?: unknown;
}

/** Reads Gecko's `browser.runtime.getBrowserInfo()` when present (needed to tell Zen apart from Firefox). */
export async function readRuntimeBrowserInfo(): Promise<RuntimeBrowserInfo | undefined> {
  const fn = (
    globalThis as { browser?: { runtime?: { getBrowserInfo?: () => Promise<RuntimeBrowserInfo> } } }
  ).browser?.runtime?.getBrowserInfo;
  if (typeof fn !== "function") return undefined;
  return fn().catch(() => undefined);
}

/** Best effort from the service worker (no DOM): runtime browser info, user agent, and Brave's `navigator.brave`. Arc reports itself as Chrome. */
export function detectBrowser(
  userAgent: string,
  nav: { brave?: unknown } = {},
  info?: RuntimeBrowserInfo,
): BrowserKind {
  if (info && ("zen" in info || (info.name && /zen/i.test(info.name)))) return "zen";
  if (/Edg\//.test(userAgent)) return "edge";
  if (nav.brave || /Brave/.test(userAgent)) return "brave";
  if (/OPR\//.test(userAgent)) return "opera";
  if (/Vivaldi/.test(userAgent)) return "vivaldi";
  if (/Zen\//.test(userAgent)) return "zen";
  if (/Firefox\//.test(userAgent)) return "firefox";
  if (/Chromium\//.test(userAgent)) return "chromium";
  if (/Safari\//.test(userAgent) && !/Chrome\//.test(userAgent)) return "safari";
  return "chrome";
}

const BROWSER_LABEL: Record<BrowserKind, string> = {
  chrome: "Chrome",
  edge: "Edge",
  brave: "Brave",
  vivaldi: "Vivaldi",
  opera: "Opera",
  chromium: "Chromium",
  zen: "Zen",
  firefox: "Firefox",
  safari: "Safari",
};

export function defaultDeviceName(
  userAgent: string,
  nav: { brave?: unknown } = {},
  info?: RuntimeBrowserInfo,
): string {
  const browser = BROWSER_LABEL[detectBrowser(userAgent, nav, info)];
  const os = /Mac OS X|Macintosh/.test(userAgent)
    ? "macOS"
    : /Windows/.test(userAgent)
      ? "Windows"
      : /CrOS/.test(userAgent)
        ? "ChromeOS"
        : /Linux/.test(userAgent)
          ? "Linux"
          : "";
  return os ? `${browser} on ${os}` : browser;
}

/** A pair offer from a page (content/pair.ts) is only trusted for the page's own origin. */
export function validateOffer(
  offer: { code?: unknown; server?: unknown },
  pageOrigin: string,
): { code: string; server: string } | null {
  if (typeof offer.code !== "string" || typeof offer.server !== "string") return null;
  const code = offer.code.trim();
  if (!/^[A-Za-z0-9-]{4,32}$/.test(code)) return null;
  // Only a page served from this computer may offer one-click pairing (the manifest only injects there, too).
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(pageOrigin)) return null;
  const server = normalizeOrigin(offer.server);
  const page = normalizeOrigin(pageOrigin);
  if (!server || !page || server !== page) return null;
  return { code, server };
}
