// Stateless tab helpers: ID parsing, restricted-URL checks, load settling, and Chrome error-page detection.
import { ToolError } from "../dispatcher";
import { pageLoadFailed } from "./page";
import { assertAllowedUrl } from "./policy";

const RESTRICTED_SCHEMES =
  /^(chrome|chrome-untrusted|chrome-search|edge|brave|opera|vivaldi|arc|about|chrome-extension|extension|moz-extension|safari-web-extension|devtools|view-source|data|javascript|file|filesystem):/i;
const STORE_HOSTS = [
  /^https?:\/\/chromewebstore\.google\.com(\/|$)/i,
  /^https?:\/\/chrome\.google\.com\/webstore(\/|$)/i,
  /^https?:\/\/microsoftedge\.microsoft\.com\/addons(\/|$)/i,
];

/** Pages Chrome forbids extensions from scripting (chrome://, the web store, other extensions, view-source:, …). */
export function isRestrictedUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  if (RESTRICTED_SCHEMES.test(url)) return true;
  return STORE_HOSTS.some((r) => r.test(url));
}

export function tabUrl(t: chrome.tabs.Tab): string {
  return t.url || t.pendingUrl || "";
}

export function parseTabId(v: unknown): number | null {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** Lists all visible tabs plus any Vixi-owned tabs hidden from `tabs.query({})` (e.g. in another Zen Space). */
export async function allKnownTabs(owned: ReadonlySet<number>): Promise<chrome.tabs.Tab[]> {
  const queried = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  const byId = new Map<number, chrome.tabs.Tab>();
  for (const t of queried) if (t.id != null && t.id >= 0) byId.set(t.id, t);
  const missing = [...owned].filter((id) => id >= 0 && !byId.has(id));
  if (missing.length) {
    const found = await Promise.all(missing.map((id) => chrome.tabs.get(id).catch(() => null)));
    for (const t of found) if (t?.id != null && t.id >= 0) byId.set(t.id, t);
  }
  return [...byId.values()];
}

/** The `groups` field of a browser.tabs result: [{name, color, tabs: [tab ids]}]. */
export function groupList(
  tabs: { id?: number; groupId?: number }[],
  groups: { id: number; title?: string; color?: string }[],
): { name: string; color: string; tabs: string[] }[] {
  const out = new Map<number, { name: string; color: string; tabs: string[] }>();
  for (const g of groups)
    out.set(g.id, { name: g.title ?? "", color: g.color ?? "grey", tabs: [] });
  for (const t of tabs) {
    if (t.id == null || t.groupId == null || t.groupId < 0) continue;
    out.get(t.groupId)?.tabs.push(String(t.id));
  }
  return [...out.values()].filter((g) => g.tabs.length > 0);
}

/** Throws `blocked_url` when the tab is on the paired server's origin or a metadata address (policy.ts). */
export function assertAllowedTab(t: chrome.tabs.Tab): void {
  assertAllowedUrl(t.url);
  assertAllowedUrl(t.pendingUrl);
}

/** Throws `restricted_url`, `page_load_failed`, or `blocked_url` when page tools cannot run on the tab. */
export function assertScriptable(t: chrome.tabs.Tab): void {
  assertAllowedTab(t);
  const url = tabUrl(t);
  if (/^chrome-error:\/\//i.test(url)) throw pageLoadFailed();
  if (isRestrictedUrl(url)) {
    throw new ToolError(
      "restricted_url",
      `Chrome does not let extensions read or control ${url.split("?")[0]}`,
    );
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/** Longer than a drag of a tab takes, and well inside the time a call may take. */
export const TABS_LOCKED_MS = 10_000;

export const isTabsLocked = (e: unknown) =>
  (e instanceof ToolError && e.code === "tabs_locked") ||
  /tabs cannot be (edited|queried) right now/i.test((e as Error)?.message ?? "");

/**
 * While the user drags a tab, in any window, Chrome refuses to create, close, select, group or capture tabs, before it has
 * done anything. So this tries again until they let go. `fn` runs anew each time: it looks up what the drag may have changed.
 */
export async function afterDrag<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const until = Date.now() + TABS_LOCKED_MS;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (!isTabsLocked(e)) throw e;
      if (Date.now() >= until)
        throw new ToolError(
          "tabs_locked",
          "The user is dragging a tab, and Chrome changes no tabs until they let go. Nothing was done; call again in a moment.",
        );
      await sleep(100, signal);
    }
  }
}

export const LOAD_TIMEOUT_MS = 30_000;

/**
 * Runs `act` (which navigates a tab) and waits until the load finishes (<= timeout), or until `usable` says that what is
 * still loading does not matter.
 * Same-document navigations and bfcache restores that never report `loading` settle after a short grace period.
 */
export async function navigateAndWait(
  act: () => Promise<number>,
  opts: {
    timeoutMs?: number;
    graceMs?: number;
    signal?: AbortSignal;
    usable?: (tabId: number) => boolean;
  } = {},
): Promise<chrome.tabs.Tab | null> {
  const timeoutMs = opts.timeoutMs ?? LOAD_TIMEOUT_MS;
  const graceMs = opts.graceMs ?? 1500;
  let tabId: number | null = null;
  let sawLoading = false;
  let done = false;
  const early: Array<[number, chrome.tabs.OnUpdatedInfo]> = [];
  const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
    if (tabId == null) {
      early.push([id, info]);
      return;
    }
    if (id !== tabId) return;
    if (info.status === "loading") sawLoading = true;
    if (info.status === "complete" && sawLoading) done = true;
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  const started = Date.now();
  try {
    tabId = await act();
    for (const [id, info] of early) onUpdated(id, info);
    while (!done && Date.now() - started < timeoutMs) {
      if (opts.signal?.aborted) throw opts.signal.reason;
      await sleep(100, opts.signal);
      let t: chrome.tabs.Tab;
      try {
        t = await chrome.tabs.get(tabId);
      } catch {
        return null;
      }
      if (t.status === "loading") sawLoading = true;
      if (sawLoading && !t.pendingUrl && opts.usable?.(tabId)) break;
      if (
        t.status === "complete" &&
        (sawLoading || Date.now() - started > graceMs) &&
        !t.pendingUrl
      )
        break;
    }
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

/** True when the tab is showing Chrome's own error page (DNS failure, refused, offline). */
export async function showsErrorPage(t: chrome.tabs.Tab | null): Promise<boolean> {
  if (!t || t.id == null) return false;
  if (/^chrome-error:\/\//i.test(t.url ?? "") || /^chrome-error:\/\//i.test(t.pendingUrl ?? ""))
    return true;
  if (t.status === "loading") return false;
  try {
    await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => 1 });
    return false;
  } catch (e) {
    return /showing error page|chrome-error:\/\//i.test((e as Error)?.message ?? "");
  }
}
