// Tab helpers: argument parsing, restricted URLs, load waiting, and the set of tabs Vixi opened.
import { ToolError } from "../dispatcher";
import type { KV } from "../store";
import { assertAllowedUrl } from "./policy";

const RESTRICTED_SCHEMES =
  /^(chrome|chrome-untrusted|chrome-search|edge|brave|opera|vivaldi|arc|about|chrome-extension|extension|moz-extension|safari-web-extension|devtools|view-source|data|javascript|file|filesystem):/i;
const STORE_HOSTS = [
  /^https?:\/\/chromewebstore\.google\.com(\/|$)/i,
  /^https?:\/\/chrome\.google\.com\/webstore(\/|$)/i,
  /^https?:\/\/microsoftedge\.microsoft\.com\/addons(\/|$)/i,
];

/** Pages extensions cannot script (chrome://, the web store, other extensions' pages, view-source:, …). */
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

/** The `groups` of a browser.tabs result, the same shape on every backend: [{name, color, tabs: [tab ids]}]. */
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

let agentTabs: AgentTabs | null = null;
/** Lets getTab default to the agent's current tab (index.ts wires the session's store in). */
export function useAgentTabs(tabs: AgentTabs | null) {
  agentTabs = tabs;
}

/**
 * No tab given: the agent's current tab (the one it last opened or named), else the newest tab it opened that is still
 * open. Never the tab the user is looking at: that one is only used when the agent names it.
 */
export async function getTab(arg: unknown): Promise<chrome.tabs.Tab> {
  if (arg == null || arg === "") {
    const current = await agentTabs?.current();
    const opened = [...((await agentTabs?.ids()) ?? [])].reverse();
    for (const id of current != null ? [current, ...opened] : opened) {
      const t = await chrome.tabs.get(id).catch(() => null);
      if (t?.id != null) return t;
    }
    throw new ToolError(
      "no_tab",
      "no tab given and you have no open tab: open one with chrome_open, or pass `tab` (from chrome_tabs) to work in one of the user's tabs",
    );
  }
  const id = parseTabId(arg);
  if (id == null) throw new ToolError("no_tab", `bad tab id ${JSON.stringify(arg)}`);
  try {
    return await chrome.tabs.get(id);
  } catch {
    throw new ToolError("no_tab", `no tab ${id} (it may have been closed; list tabs again)`);
  }
}

/** Throws `blocked_url` when the tab is on the paired server's origin or a metadata address (policy.ts): no tool may touch it. */
export function assertAllowedTab(t: chrome.tabs.Tab) {
  assertAllowedUrl(t.url);
  assertAllowedUrl(t.pendingUrl);
}

/** Throws `restricted_url` when page tools cannot run on the tab (and `blocked_url` for a tab no tool may touch). */
export function assertScriptable(t: chrome.tabs.Tab) {
  assertAllowedTab(t);
  const url = tabUrl(t);
  if (/^chrome-error:\/\//i.test(url)) {
    // Chrome's error page: the address did not load
    throw new ToolError(
      "page_load_failed",
      "The page didn't load (the address may be mistyped or the site is unreachable). Check the address and try again.",
    );
  }
  if (isRestrictedUrl(url))
    throw new ToolError(
      "restricted_url",
      `Chrome does not let extensions read or control ${url.split("?")[0]}`,
    );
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

export const LOAD_TIMEOUT_MS = 30_000;

/**
 * Run `act` (which navigates a tab) and wait until that load completes (≤ timeout, then return anyway).
 * Same-document navigations and bfcache restores that never report `loading` settle after a short grace period.
 */
export async function navigateAndWait(
  act: () => Promise<number>,
  opts: { timeoutMs?: number; graceMs?: number; signal?: AbortSignal } = {},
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
      await sleep(100);
      let t: chrome.tabs.Tab;
      try {
        t = await chrome.tabs.get(tabId);
      } catch {
        return null; // closed
      }
      if (t.status === "loading") sawLoading = true;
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

/** Waits until the tab is not loading (≤ timeout). Used after clicks / key presses that may navigate. */
export async function settle(
  tabId: number,
  opts: { quietMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<chrome.tabs.Tab | null> {
  const quiet = opts.quietMs ?? 350;
  const timeout = opts.timeoutMs ?? 10_000;
  const started = Date.now();
  await sleep(quiet, opts.signal);
  while (Date.now() - started < timeout) {
    let t: chrome.tabs.Tab;
    try {
      t = await chrome.tabs.get(tabId);
    } catch {
      return null;
    }
    if (t.status !== "loading") return t;
    await sleep(150, opts.signal);
  }
  return chrome.tabs.get(tabId).catch(() => null);
}

// ------------------------------------------------------------------ tabs Vixi opened

const AGENT_TABS = "agentTabs";

const CURRENT_TAB = "currentTab";

/** The ids of tabs Vixi opened (kept in session storage; the "Vixi" tab group itself is managed by VixiSession). */
export class AgentTabs {
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private session: KV) {}

  async ids(): Promise<Set<number>> {
    return new Set((await this.session.get<number[]>(AGENT_TABS)) ?? []);
  }

  /** Read-modify-writes one after another: two tabs opened at once must both be kept. */
  private serial(fn: () => Promise<void>): Promise<void> {
    const p = this.writes.then(fn);
    this.writes = p.catch(() => undefined);
    return p;
  }

  add(tabId: number) {
    return this.serial(async () => {
      const s = await this.ids();
      s.add(tabId);
      await this.session.set(AGENT_TABS, [...s]);
    });
  }

  remove(tabId: number) {
    return this.serial(async () => {
      const s = await this.ids();
      if (s.delete(tabId)) await this.session.set(AGENT_TABS, [...s]);
      if ((await this.current()) === tabId) await this.session.remove(CURRENT_TAB);
    });
  }

  /** The tab tools use when none is named (kept in session storage: the worker restarts often). */
  async current(): Promise<number | undefined> {
    return this.session.get<number>(CURRENT_TAB);
  }

  async setCurrent(tabId: number) {
    if ((await this.current()) !== tabId) await this.session.set(CURRENT_TAB, tabId);
  }
}

/**
 * True when the tab is showing Chrome's own error page (DNS failure, refused, offline): the tab URL is chrome-error://, or
 * Chrome refuses to run a script in it ("Frame with ID 0 is showing error page").
 */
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
