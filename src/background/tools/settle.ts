// When a page is done with what an action set off. A model that reads the page too early sees it as it was and has to look
// again, so an action's answer, and a step that reads the page after an action, waits here: for the document to load, and for
// the requests the page made since. What never ends (a long poll, a stream) is not waited for (logs.ts).
import type { Scope, ToolDeps } from "./common";
import { sleep } from "./tabs";

/** How long after a click or key press a page usually starts loading or asks its server something. */
export const REACT_MS = 350;
/** From a step of a batch, or an answer to a request, to the page showing it. */
export const DRAW_MS = 100;
/** From a page having loaded to its scripts asking for what it shows. */
const START_MS = 50;
const WORK_MS = 3000;
const LOAD_MS = 10_000;
/** Pictures and trackers may take much longer than the page: once its content is there, they get this long. */
const REST_MS = 1000;
const POLL_MS = 50;

/** Whether a page that is still loading has its content: the document, and the answers it asked for. */
export function isUsable(d: ToolDeps, tabId: number): boolean {
  if (!d.cdp.isAttached(tabId)) return false;
  const log = d.cdp.log(tabId);
  return !!log.domReadyAt && Date.now() - log.domReadyAt > REST_MS && !log.waitingFor().length;
}

/**
 * Waits, for at least `atLeast` ms, until the page has loaded and has the answers to its requests after number `since`
 * (null: do not wait for those). Answers null when the tab is gone.
 */
export async function settled(
  { d, t, signal }: Pick<Scope, "d" | "t" | "signal">,
  since: number | null,
  atLeast = START_MS,
): Promise<chrome.tabs.Tab | null> {
  const started = Date.now();
  await sleep(atLeast, signal);
  for (;;) {
    const tab = await chrome.tabs.get(t.id).catch(() => null);
    if (!tab) return null;
    const log = d.cdp.hasLog(t.id) ? d.cdp.log(t.id) : null;
    if (log?.dialog) return tab; // it blocks the page
    const loading = tab.status === "loading" && !isUsable(d, t.id);
    const waiting =
      since != null &&
      !!log &&
      (log.waitingFor(since).length > 0 || Date.now() - log.lastAnswerAt < DRAW_MS);
    if (!loading && !waiting) return tab;
    if (Date.now() - started >= (loading ? LOAD_MS : WORK_MS)) return tab;
    await sleep(POLL_MS, signal);
  }
}
