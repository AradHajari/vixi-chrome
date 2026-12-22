// Values that must not reach the model: a tab's address can carry an OAuth code, a SAML assertion or a signed link.
// Used wherever a URL leaves the browser (tab lists, tool results, captured network records) and again by the MCP server.

const SECRET_PARAM =
  /^(?:code|key|auth|authorization|sig|hmac|session|sessionid|sid|jwt|otp|pwd|ticket|samlrequest|samlresponse|relaystate|wctx|wresult|awsaccesskeyid)$|(?:token|secret|passw(?:or)?d|signature|credentials?|assertion|csrf|xsrf|api[-_]?key|(?:access|private|secret|signing|session|auth)[-_]?key)$|[_-](?:sig|otp|jwt|sid)$/i;
/** Pagination cursors end in "token" but open nothing: a model needs them to follow "next page" links. */
const PAGE_TOKEN = /^(?:page|next|prev|previous|continuation|cursor|sync)[-_]?token$/i;
/** OAuth's state and nonce are secrets only in a sign-in flow, not in ?state=CA. */
const FLOW_PARAM = /^(?:state|nonce)$/i;
const FLOW = /(?:^|\/)(?:callback|oauth2?|auth|authorize|login|signin|sso|saml)(?:\/|$)/i;
/** Long opaque values are almost always tokens, whatever their parameter is called. */
const LONG_VALUE = 200;
const MAX_URL = 500;
const RELATIVE_BASE = "https://relative.invalid";

const redactParams = (p: URLSearchParams, depth: number, path: string): boolean => {
  let changed = false;
  const flow = p.has("code") || p.has("client_id") || p.has("id_token") || FLOW.test(path);
  for (const [k, v] of [...p.entries()]) {
    if (!v || PAGE_TOKEN.test(k)) continue;
    // A redirect target (?next=https%3A%2F%2F…%3Fcode%3D…) carries its own secrets.
    const nv =
      SECRET_PARAM.test(k) || (flow && FLOW_PARAM.test(k)) || v.length > LONG_VALUE
        ? "[redacted]"
        : depth < 2 && /[?#]/.test(v)
          ? redact(v, depth + 1)
          : null;
    if (nv != null) {
      p.set(k, nv);
      changed = true;
    }
  }
  return changed;
};

/** The URL with its secrets replaced, or null when it has none. */
function redact(raw: string, depth = 0): string | null {
  let u: URL;
  let relative = false;
  try {
    u = new URL(raw);
  } catch {
    // A relative link (an attribute as written: /callback?code=…) carries tokens too.
    if (!/[?#]/.test(raw)) return null;
    try {
      u = new URL(raw, RELATIVE_BASE);
      relative = u.origin === RELATIVE_BASE;
    } catch {
      return null;
    }
  }
  let changed = false;
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    changed = true;
  }
  if (redactParams(u.searchParams, depth, u.pathname)) changed = true;
  // Implicit-flow OAuth and some SPAs put tokens in the fragment (#access_token=…).
  // Hash routers keep their own query after the route: #/callback?code=…
  if (u.hash.includes("=")) {
    const frag = u.hash.slice(1);
    const q = frag.indexOf("?");
    const eq = frag.indexOf("=");
    // A `?` is the route's own query only when it comes before every `=`: #token=…&next=/a?b is all parameters.
    const [route, query] =
      q >= 0 && q < eq ? [frag.slice(0, q + 1), frag.slice(q + 1)] : ["", frag];
    const h = new URLSearchParams(query);
    if (redactParams(h, depth, u.pathname + route)) {
      u.hash = route + h.toString();
      changed = true;
    }
  }
  if (!changed) return null;
  const full = u.toString();
  return (relative ? full.slice(RELATIVE_BASE.length + (/^[?#]/.test(raw) ? 1 : 0)) : full).replace(
    /%5Bredacted%5D/gi,
    "[redacted]",
  );
}

/** The URL with credentials and token-looking query or fragment values replaced, capped in length. */
export function redactUrl(raw: string): string {
  const out = redact(raw) ?? raw;
  return out.length > MAX_URL ? `${out.slice(0, MAX_URL)}…` : out;
}

// An absolute URL, or a path / query / fragment that starts a word (link targets, attributes, JSON-escaped paths).
const URL_IN_TEXT =
  /(?:(?:https?|wss?):\/\/|(?<![^\s"'`<>()[\]{}=\\])[/?#])[^\s"'`<>()[\]{}|\\^]*/gi;

/** Text with every URL in it (a snapshot's link targets, HTML attributes, log lines) redacted like redactUrl. */
export function redactUrlsInText(s: string): string {
  if (!s.includes("=") || !/[?#]/.test(s)) return s;
  return s.replace(URL_IN_TEXT, (m) => {
    if (!m.includes("=") || !/[?#]/.test(m)) return m;
    // In HTML, `&` between parameters is written `&amp;`.
    const amp = m.includes("&amp;");
    const out = redact(amp ? m.replaceAll("&amp;", "&") : m);
    return out == null ? m : amp ? out.replaceAll("&", "&amp;") : out;
  });
}

const URL_KEY = /^(url|href|src|action|formaction|[a-zA-Z]+Url|[a-z]+_url)$/;

/**
 * A tool result with every URL redacted, in URL-valued fields and inside any other text: one pass where results
 * leave the extension, so a new field or code path cannot leak a token by forgetting to call redactUrl.
 */
export function redactUrlFields<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactUrlsInText(value) as T;
  if (depth > 8 || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactUrlFields(v, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] =
      typeof v === "string" && URL_KEY.test(k) ? redactUrl(v) : redactUrlFields(v, depth + 1);
  }
  return out as T;
}

/**
 * The first `max` characters of page-controlled text, ending between words, so that a pattern sees a secret whole or not at
 * all. Redaction is roughly linear, but its cost must not be the page's choice: call this before it.
 */
export function clipWhole(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  while (end > 0 && !/[\s"'<>,;]/.test(s[end - 1]!)) end--;
  return s.slice(0, end || max);
}

// Quantifiers are bounded: an open-ended one makes a crafted run of text (eyJa-eyJa-…) take seconds.
const TOKEN_TEXT =
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*|\beyJ[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]*|\b(?:sk-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})/g;
// "accessToken":"…", its escaped form inside another string, and the JavaScript spelling accessToken: '…'.
const SECRET_JSON =
  /((\\{0,4}["']|(?<![\w$-]))(?:[\w-]{0,64}(?:token|secret|password|passwd|authorization|(?:api|access|private|client|encryption|signing|auth)[_-]?key|session|jwt|credential|signature|cvv|cvc)[\w-]{0,64}|otp|ssn|pwd|pin)\2\s{0,20}:\s{0,20})(\\{0,4}["'])(?:(?!\3)[^\n]){3,8192}\3/gi;
/** A bare number is secret only under a name that ends in one: "otp": 123456, not "max_tokens": 4096. */
const SECRET_NUMBER =
  /((\\{0,4}["']|(?<![\w$-]))(?:[\w-]{0,64}(?:token|secret|password|passwd|cvv|cvc|otp|pin)|ssn|pwd)\2\s{0,20}:\s{0,20})\d{3,}/gi;

/** Text (a console message, a log line) with bearer tokens, JWTs, well-known API keys and secret JSON values replaced. */
export function redactTokens(s: string): string {
  return s
    .replace(TOKEN_TEXT, (_m, scheme?: string) => (scheme ? `${scheme} [redacted]` : "[redacted]"))
    .replace(SECRET_JSON, "$1$3[redacted]$3")
    .replace(SECRET_NUMBER, '$1"[redacted]"');
}

const FORM_PAIR = /(^|[?&;\s])([\w.%[\]-]+)=([^&;\s"'<>]+)/g;
const HTML_SECRET =
  /(<(?:meta|input)\b[^>]{0,500}?\b(?:name|id|property)\s{0,9}=\s{0,9}["'][^"']{0,99}(?:csrf|xsrf|token|secret|password|api[-_]?key)[^"']{0,99}["'][^>]{0,500}?\b(?:content|value)\s{0,9}=\s{0,9}["'])[^"']*/gi;

/** A request or response body (JSON, form-encoded, HTML) with its secret-looking values replaced. */
export function redactBody(s: string): string {
  return redactTokens(s)
    .replace(FORM_PAIR, (m, pre: string, k: string) =>
      SECRET_PARAM.test(k) ? `${pre}${k}=[redacted]` : m,
    )
    .replace(HTML_SECRET, "$1[redacted]");
}
