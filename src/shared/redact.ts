// Values that must not reach the model: a tab's address can carry an OAuth code, a SAML assertion or a signed link.
// Used wherever a URL leaves the browser (tab lists, tool results, captured network records) and again by the MCP server.

const SECRET_PARAM =
  /^(access_token|id_token|refresh_token|token|auth_token|api[-_]?key|key|secret|client_secret|password|passwd|pwd|code|auth|authorization|sig|signature|session|sessionid|sid|jwt|otp|state|nonce|ticket|assertion|credential|samlrequest|samlresponse|relaystate|wctx|wresult|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)$/i;
/** Long opaque values are almost always tokens, whatever their parameter is called. */
const LONG_VALUE = 200;
const MAX_URL = 500;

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
  try {
    u = new URL(raw);
  } catch {
    return raw.slice(0, MAX_URL);
  }
  let changed = false;
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    changed = true;
  }
  if (redactParams(u.searchParams)) changed = true;
  // Implicit-flow OAuth and some SPAs put tokens in the fragment (#access_token=…).
  if (u.hash.includes("=")) {
    const h = new URLSearchParams(u.hash.slice(1));
    if (redactParams(h)) {
      u.hash = h.toString();
      changed = true;
    }
  }
  const out = changed ? u.toString().replace(/%5Bredacted%5D/gi, "[redacted]") : raw;
  return out.length > MAX_URL ? `${out.slice(0, MAX_URL)}…` : out;
}
