// One-click pairing: the Vixi app's Settings → Browser page renders
// <meta name="vixi-browser-pair" content='{"code":"…","server":"https://…"}'>. Offer it to the service worker, which only
// accepts the page's own origin and asks the user to confirm before pairing.
const META = 'meta[name="vixi-browser-pair"]';

function offer(): boolean {
  const el = document.querySelector<HTMLMetaElement>(META);
  if (!el) return false;
  let parsed: { code?: unknown; server?: unknown };
  try {
    parsed = JSON.parse(el.content) as typeof parsed;
  } catch {
    return false;
  }
  if (typeof parsed.code !== "string" || typeof parsed.server !== "string") return false;
  void chrome.runtime
    .sendMessage({ type: "pairOffer", code: parsed.code, server: parsed.server })
    .catch(() => undefined);
  return true;
}

// The app is a SPA: the meta may appear after document_idle, so watch briefly when the URL looks like a pairing link (the
// app's Settings → Browser `?pair=`, or a standalone MCP server's `/pair?code=`, which usually renders it up front).
const q = new URLSearchParams(location.search);
if (
  !offer() &&
  ((q.has("pair") && /\/settings\/browser\/?$/.test(location.pathname)) ||
    (q.has("code") && /\/pair\/?$/.test(location.pathname)))
) {
  const obs = new MutationObserver(() => {
    if (offer()) obs.disconnect();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => obs.disconnect(), 15_000);
}
