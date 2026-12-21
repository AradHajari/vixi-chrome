// Where Vixi may never act in the user's browser, whatever the cloud asks (security audit 2026-11-11):
//  - Vixi's own origins. The web app keeps the account's tokens and device key in that origin's storage, so an agent that
//    could script it (evaluate, storage, network capture, clicks) would become the account owner.
//  - Cloud metadata, unspecified (0.0.0.0 / ::) and link-local addresses (169.254.0.0/16, fe80::/10, fd00:ec2::/32, ...).
// localhost and private LAN addresses stay allowed (the coding / devtools features use them).
//
// ONE policy, used three ways so it also holds for frames, redirects and navigations that race a call:
//  - isBlockedUrl / assertAllowedUrl: checked on every address a tool is given and on the tab at the start AND end of every
//    tab tool (common.ts tabTool), after every navigation (open / navigate / window), and on captured network records.
//  - pageGuardPattern(): the same rule as a RegExp source, tested against `location` INSIDE the document by every script
//    the extension injects (page.ts) and prefixed to Runtime.evaluate (pageGuardPrefix), so the check and the action run
//    in the same document: a frame, a redirect or a navigation between "check the tab" and "run" cannot get around it.
import { ToolError } from "../hnp";

/** Hosts always treated as Vixi's own, with every subdomain (none built in: the paired server is added by setOwnOrigins). */
export const OWN_HOST_SUFFIXES: string[] = [];
/** Exact hosts (any port). */
export const OWN_HOSTS: string[] = [];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PORT = "(?::\\d+)?";

const OWN_STATIC = [
  ...OWN_HOST_SUFFIXES.map((h) => `(?:[^/]*\\.)?${esc(h)}\\.?${PORT}`),
  ...OWN_HOSTS.map((h) => `${esc(h)}\\.?${PORT}`),
];

const METADATA = [
  `0\\.0\\.0\\.0\\.?${PORT}`, // unspecified IPv4 (aliases localhost/interfaces on Linux/macOS)
  `\\[(?:0{0,4}:){1,7}0{0,4}\\]${PORT}`, // unspecified IPv6 (::, 0:0:0:0:0:0:0:0)
  `169\\.254\\.\\d+\\.\\d+\\.?${PORT}`, // IPv4 link-local (AWS / GCP / Azure / DO metadata live here)
  `\\[fe[89ab][0-9a-f]:[^\\]]*\\]${PORT}`, // IPv6 link-local fe80::/10
  `\\[fd00:ec2:[^\\]]*\\]${PORT}`, // AWS IMDS / ECS over IPv6
  `\\[(?:::(?:ffff:)?|(?:0{1,4}:){5}(?:ffff|0{1,4}):)(?:a9fe:[0-9a-f]{1,4}|169\\.254\\.\\d+\\.\\d+|0:0|0\\.0\\.0\\.0)\\]${PORT}`, // IPv4-mapped/compatible IPv6 for 169.254.0.0/16 and 0.0.0.0
  `100\\.100\\.100\\.200\\.?${PORT}`, // Alibaba Cloud
  `192\\.0\\.0\\.192\\.?${PORT}`, // Oracle Cloud
  `metadata(?:\\.google\\.internal|\\.goog)?\\.?${PORT}`,
  `instance-data(?:\\.ec2\\.internal)?\\.?${PORT}`,
];

/** The paired Vixi server's origin (index.ts): exact host[:port]. */
let extraOwn: string[] = [];

/** Registers the configured site / app / API / edge origins (http(s) or ws(s) URLs; anything unparsable is ignored). */
export function setOwnOrigins(urls: Array<string | null | undefined>): void {
  const out = new Set<string>();
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (!u.host) continue;
      const host = u.hostname.toLowerCase();
      // A server on loopback is the same server under every loopback name: block them all on its port.
      if (/^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(host)) {
        const port = u.port ? `:${u.port}` : "";
        for (const alias of [
          "localhost",
          "127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}",
          "\\[::1\\]",
          // Also reach the same server: 0.0.0.0 and [::] (macOS, Linux) and IPv4-mapped loopback, which URL parsing
          // writes in hex ([::ffff:127.0.0.1] becomes [::ffff:7f00:1]).
          "0\\.0\\.0\\.0",
          "\\[::\\]",
          "\\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\\]",
        ])
          out.add(`${alias}${esc(port)}`);
      } else out.add(esc(u.host.toLowerCase()));
    } catch {
      /* not a URL */
    }
  }
  extraOwn = [...out];
}

const anchored = (alts: string[]) => `(?:^|/)(?:${alts.join("|")})$`;
const ownPattern = () => anchored([...OWN_STATIC, ...extraOwn]);
const META_RE = new RegExp(anchored(METADATA));

/**
 * RegExp source matching `location.host` (or `location.origin`, for blob: documents) of a document no tool may touch.
 * Passed into injected page functions, which cannot close over extension code.
 */
export function pageGuardPattern(): string {
  return anchored([...OWN_STATIC, ...extraOwn, ...METADATA]);
}

export const PAGE_GUARD_ERROR = "vixi_blocked_origin";

/** A statement to put in front of a script run with Runtime.evaluate: it throws inside a blocked document. */
export function pageGuardPrefix(): string {
  // Regex literals, not `new RegExp`: the expression that follows runs in the same script, and a hoisted
  // `function RegExp(){}` in it would replace the global before this line runs. A literal uses the built-in.
  const literal = `/${pageGuardPattern().replace(/\//g, "\\/")}/i`;
  return `if((location.protocol&&!/^(?:https?|about):$/i.test(location.protocol))||${literal}.test((location.host||location.origin).replace(/\\.(?=:|$)/,"")))throw new Error(${JSON.stringify(PAGE_GUARD_ERROR)});`;
}

export type BlockReason = "own" | "metadata";

/** Parses legacy non-canonical IPv4 forms (decimal integer, hex 0x..., octal 0..., shorthand 169.254.43518) to dotted IPv4. */
function parseIpv4Part(part: string): number | null {
  if (!part) return null;
  let n: number;
  if (/^0x[0-9a-f]+$/i.test(part)) n = Number.parseInt(part.slice(2), 16);
  else if (/^0[0-7]+$/.test(part)) n = Number.parseInt(part, 8);
  else if (/^\d+$/.test(part)) n = Number.parseInt(part, 10);
  else return null;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function canonicalIpv4(host: string): string | null {
  const bare = host.replace(/\.+$/, "");
  const parts = bare.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const v = parseIpv4Part(p);
    if (v === null) return null;
    nums.push(v);
  }
  const last = nums[nums.length - 1]!;
  const maxLast = 256 ** (5 - nums.length) - 1;
  if (last > maxLast) return null;
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i]! > 255) return null;
  }
  let ip = last;
  for (let i = 0; i < nums.length - 1; i++) {
    ip += nums[i]! * 256 ** (3 - i);
  }
  return `${(ip >>> 24) & 255}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`;
}

function unwrapNestedScheme(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 8; i++) {
    if (/^blob:/i.test(s)) {
      s = s.slice(5).trim();
      continue;
    }
    if (/^filesystem:/i.test(s)) {
      s = s.slice(11).trim();
      continue;
    }
    break;
  }
  return s;
}

function hostOf(url: string): { host: string; hostname: string } | null {
  const s = unwrapNestedScheme(url);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (!/^(https?|wss?):$/.test(u.protocol)) return null;
    const rawHost = u.hostname.toLowerCase();
    const cleanHostname = rawHost.replace(/\.+$/, "");
    const ipv4 = canonicalIpv4(cleanHostname);
    const normHostname = ipv4 ?? cleanHostname;
    const host = u.port ? `${normHostname}:${u.port}` : normHostname;
    return { host, hostname: normHostname };
  } catch {
    return null;
  }
}

function isBlockedIpv4OrIpv6(hostname: string): boolean {
  const ip = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (ip === "0.0.0.0" || ip === "::") return true;
  if (/^169\.254\.\d+\.\d+$/.test(ip) || ip === "100.100.100.200" || ip === "192.0.0.192")
    return true;
  // IPv6 forms (expanded or compressed, including ::ffff:169.254.x.y, ::ffff:a9fe:xxxx, ::ffff:0.0.0.0, fe80::/10, fd00:ec2::/32)
  if (!ip.includes(":")) return false;
  if (/^fe[89ab][0-9a-f]:/.test(ip) || /^fd00:ec2:/.test(ip)) return true;
  // Expand IPv6 into 8 16-bit groups to catch all zero-padded / non-canonical encodings.
  const embedded = ip.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  let v6 = ip;
  if (embedded) {
    const octs = embedded[2]!.split(".").map(Number);
    if (octs.length !== 4 || octs.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return false;
    const hi = ((octs[0]! << 8) | octs[1]!).toString(16);
    const lo = ((octs[2]! << 8) | octs[3]!).toString(16);
    v6 = `${embedded[1]}${hi}:${lo}`;
  }
  const halves = v6.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return false;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map((g) =>
    Number.parseInt(g, 16),
  );
  if (groups.length !== 8 || groups.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff))
    return false;
  // :: (unspecified)
  if (groups.every((g) => g === 0)) return true;
  // fe80::/10 (link-local)
  if ((groups[0]! & 0xffc0) === 0xfe80) return true;
  // fd00:ec2::/32 (AWS IMDS / ECS IPv6)
  if (groups[0] === 0xfd00 && groups[1] === 0x0ec2) return true;
  // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    (groups[5] === 0xffff || groups[5] === 0);
  if (isV4Mapped) {
    const a = (groups[6]! >>> 8) & 255;
    const b = groups[6]! & 255;
    const c = (groups[7]! >>> 8) & 255;
    const d = groups[7]! & 255;
    if (a === 0 && b === 0 && c === 0 && d === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    if (a === 192 && b === 0 && c === 0 && d === 192) return true;
  }
  return false;
}

/** Why no tool may open, read or control this address; null when it is fine. */
export function blockReason(url: string | undefined | null): BlockReason | null {
  if (!url) return null;
  const parsed = hostOf(url);
  if (!parsed) return null;
  if (new RegExp(ownPattern(), "i").test(parsed.host)) return "own";
  if (META_RE.test(parsed.host) || isBlockedIpv4OrIpv6(parsed.hostname)) return "metadata";
  return null;
}

export function isBlockedUrl(url: string | undefined | null): boolean {
  return blockReason(url) != null;
}

export function blockedError(reason: BlockReason = "own"): ToolError {
  return new ToolError(
    "blocked_url",
    reason === "own"
      ? "This address belongs to the server the extension is paired with, which holds the pairing and the user's session, so no tool may open, read or control it. This protection stays on: do not retry and do not switch to another tool to get around it."
      : "Cloud metadata and link-local addresses (169.254.x.x and similar) are blocked inside the extension.",
  );
}

export function assertAllowedUrl(url: string | undefined | null): void {
  const r = blockReason(url);
  if (r) throw blockedError(r);
}
