import { renderHeader, renderStatus, send, watchStatus } from "../shared/ui";

const root = document.getElementById("status")!;
const header = document.getElementById("header")!;
watchStatus((s) => {
  renderHeader(header, s);
  renderStatus(root, s);
  if ((s.phase === "unpaired" || s.phase === "revoked") && !s.offer) void offerFromActiveTab();
});

let checkedTab = false;
async function offerFromActiveTab() {
  if (checkedTab) return;
  checkedTab = true;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url) return;
  try {
    const url = new URL(tab.url);
    const code = url.searchParams.get("code");
    if (!/^https?:$/.test(url.protocol) || !code || !/\/pair\/?$/.test(url.pathname)) return;
    const status = await send({
      type: "pairLinkOffer",
      code,
      server: url.origin,
      origin: url.origin,
    });
    renderStatus(root, status);
  } catch {
    /* Restricted tabs cannot provide a pairing link. */
  }
}
