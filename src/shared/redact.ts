// Values that must not reach the model: a tab's address can carry an OAuth code, a SAML assertion or a signed link.
// Used wherever a URL leaves the browser (tab lists, tool results, captured network records) and again by the MCP server.

const SECRET_PARAM =
  /^(access_token|id_token|refresh_token|token|auth_token|api[-_]?key|key|secret|client_secret|password|passwd|pwd|code|auth|authorization|sig|signature|session|sessionid|sid|jwt|otp|state|nonce|ticket|assertion|credential|samlrequest|samlresponse|relaystate|wctx|wresult|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)$/i;
/** Long opaque values are almost always tokens, whatever their parameter is called. */
const LONG_VALUE = 200;
const MAX_URL = 500;
const RELATIVE_BASE = "https://relative.invalid";

const redactParams = (p: URLSearchParams): boolean => {
  let changed = false;
  for (const [k, v] of [...p.entries()]) {
    if (SECRET_PARAM.test(k) || v.length > LONG_VALUE) {
      p.set(k, "[redacted]");
      changed = true;
    }
  }
  return changed;
};

/** The URL with credentials and token-looking query or fragment values replaced, capped in length. */
export function redactUrl(raw: string): string {
  let u: URL;
  let relative = false;
  try {
    u = new URL(raw);
  } catch {
    // A relative link (an attribute as written: /callback?code=…) carries tokens too.
    if (!/[?#]/.test(raw)) return raw.slice(0, MAX_URL);
    try {
      u = new URL(raw, RELATIVE_BASE);
      relative = u.origin === RELATIVE_BASE;
    } catch {
      return raw.slice(0, MAX_URL);
    }
  }
  let changed = false;
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    changed = true;
  }
  if (redactParams(u.searchParams)) changed = true;
  // Implicit-flow OAuth and some SPAs put tokens in the fragment (#access_token=…).
  // Hash routers keep their own query after the route: #/callback?code=…
  if (u.hash.includes("=")) {
    const frag = u.hash.slice(1);
    const q = frag.indexOf("?");
    const eq = frag.indexOf("=");
    // A `?` is the route's own query only when it comes before every `=`: #token=…&next=/a?b is all parameters.
    const [route, query] = q >= 0 && q < eq ? [frag.slice(0, q + 1), frag.slice(q + 1)] : ["", frag];
    const h = new URLSearchParams(query);
    if (redactParams(h)) {
      u.hash = route + h.toString();
      changed = true;
    }
  }
  const full = u.toString();
  const out = changed
    ? (relative ? full.slice(RELATIVE_BASE.length) : full).replace(/%5Bredacted%5D/gi, "[redacted]")
    : raw;
  return out.length > MAX_URL ? `${out.slice(0, MAX_URL)}…` : out;
}

const URL_KEY = /^(url|href|src|action|formaction|[a-zA-Z]+Url|[a-z]+_url)$/;

/**
 * A tool result with every URL-valued field redacted: one pass where results leave the extension, so a new
 * field or code path cannot leak a token by forgetting to call redactUrl.
 */
export function redactUrlFields<T>(value: T, depth = 0): T {
  if (depth > 8 || value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactUrlFields(v, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = typeof v === "string" && URL_KEY.test(k) ? redactUrl(v) : redactUrlFields(v, depth + 1);
  }
  return out as T;
}
