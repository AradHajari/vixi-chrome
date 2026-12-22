// Single source of truth for Vixi's browser workspace: which tabs Vixi owns, where new tabs open,
// popup attribution & focus protection, per-tab control state (active / idle / takeover / stopped),
// and the in-page indicator (injected strictly into tracked tabs — never globally on <all_urls>).
//
// Invariants:
//   - Vixi-created tabs (`owned: true`) live in one red "Vixi" tab group inside a single workspace
//     window, opened in the background by default so the user's active tab and window stay untouched.
//   - Explicitly targeted user tabs (`owned: false`) keep their own group and tab-strip position;
//     they receive the indicator only while active and are never yanked into or out of tab groups.
//   - Control state (Stop / Take over / Hand back / Dismiss) has one authoritative state machine and
//     one timer schedule here — never duplicated across CDP or separate tab stores.
import { redactUrl } from "../shared/redact";
import { ToolError } from "./dispatcher";
import type { KV } from "./store";
import type { CdpManager } from "./tools/cdp";
import { isBlockedUrl } from "./tools/policy";
import { parseTabId, sleep, tabUrl } from "./tools/tabs";
import type { OverlayMsg, OverlayState } from "../page/overlay";

export const GROUP_TITLE = "Vixi";
export const GROUP_COLOR = "red" as const;
export const IDLE_MS = 15_000;
export const RELEASE_MS = 90_000;
export const STOP_MS = 120_000;
export const TAKEOVER_MS = 15 * 60_000;
export const OVERLAY_FILE = "page/overlay.js";

const STORAGE_KEY = "vixiWorkspace";

export type TabState = OverlayState;

export interface TabRecord {
  tabId: number;
  /** True when Vixi created this tab (via open or a popup spawned by an owned tab). */
  owned: boolean;
  state: TabState;
  /** True while the overlay / active session is attached to this tab. */
  attached: boolean;
  lastCall: number;
  /** Expiry timestamp (ms) for "stopped" or "takeover". */
  until?: number;
}

interface PersistedWorkspace {
  currentTabId: number | null;
  tabs: TabRecord[];
}

interface LinkedCall {
  tabId: number;
  ac: AbortController;
  abortOnClose: boolean;
}

export interface PopupWatcher {
  /** Await before acting so the user's current tab and focused window are recorded before a popup takes focus. */
  ready: Promise<void>;
  stop: () => void;
  /** Adopts captured popups and returns their summaries; rejects cleanly without adopting if `signal` aborts. */
  collect: (
    settleMs?: number,
    signal?: AbortSignal,
  ) => Promise<Array<{ tab: string; url: string; title: string }>>;
}

/**
 * Picks which Chrome window a new agent tab opens in (strictly normal, non-incognito windows):
 *   1. A window that already holds Vixi's workspace (existing "Vixi" tab group or owned Vixi tabs),
 *      preferring `anchorWindowId` then `lastFocusedId` when multiple workspace windows exist.
 *   2. Otherwise, a window where Vixi is actively working (`anchorWindowId` or any attached tab's window),
 *      keeping companion tabs in the same window as the tab the agent was already using.
 *   3. Otherwise (starting fresh), the user's last-focused normal window, or any normal window.
 *   4. `undefined` when no normal non-incognito window exists (caller creates a new normal window).
 */
export function pickWorkspaceWindow(input: {
  windows: chrome.windows.Window[];
  lastFocusedId?: number;
  workspaceWindowIds?: Iterable<number>;
  activeSessionWindowIds?: Iterable<number>;
  anchorWindowId?: number;
}): chrome.windows.Window | undefined {
  const normal = input.windows.filter((w) => w.type === "normal" && !w.incognito && w.id != null);
  if (!normal.length) return undefined;
  const pickFrom = (pool: chrome.windows.Window[]) =>
    (input.anchorWindowId != null ? pool.find((w) => w.id === input.anchorWindowId) : undefined) ??
    pool.find((w) => w.id === input.lastFocusedId) ??
    pool[0];

  const ws = new Set(input.workspaceWindowIds ?? []);
  const inWorkspace = normal.filter((w) => ws.has(w.id!));
  if (inWorkspace.length) return pickFrom(inWorkspace);

  const active = new Set(input.activeSessionWindowIds ?? []);
  if (input.anchorWindowId != null) active.add(input.anchorWindowId);
  const inActive = normal.filter((w) => active.has(w.id!));
  if (inActive.length) return pickFrom(inActive);

  return normal.find((w) => w.id === input.lastFocusedId) ?? normal[0];
}

export const agentTabCreateOptions = (
  url: string,
  windowId: number,
  foreground: boolean,
  index?: number,
): chrome.tabs.CreateProperties => ({
  url,
  windowId,
  active: foreground,
  ...(index != null ? { index } : {}),
});

export class Workspace {
  private recs = new Map<number, TabRecord>();
  private currentTabId: number | null = null;
  private timers = new Map<
    number,
    { idle?: ReturnType<typeof setTimeout>; release?: ReturnType<typeof setTimeout> }
  >();
  private linked = new Set<LinkedCall>();
  private entering = new Map<number, Promise<TabRecord>>();
  private groupingByWindow = new Map<number, Promise<void>>();
  private opening: Promise<unknown> = Promise.resolve();
  private persisting: Promise<void> = Promise.resolve();
  private loaded: Promise<void> | null = null;
  private isLoaded = false;

  /** Continuous view of the user's active tab per window and focused window, excluding tabs Vixi creates. */
  private userActiveTab = new Map<number, number>();
  private userFocusedWindow: number | null = null;
  private creatingTabs = new Set<number>();
  private popupWindows = new Set<number>();
  private activeWatchers = new Set<number>();

  constructor(
    private kv: KV,
    private cdp: CdpManager,
    private now: () => number = Date.now,
  ) {}

  /** Restore workspace state after an MV3 service-worker restart. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const saved = await this.kv.get<PersistedWorkspace>(STORAGE_KEY).catch(() => undefined);
      let pruned = false;
      if (saved && Array.isArray(saved.tabs)) {
        for (const r of saved.tabs) {
          try {
            await chrome.tabs.get(r.tabId);
          } catch {
            pruned = true;
            continue;
          }
          this.recs.set(r.tabId, r);
          if (r.attached) {
            if (r.state !== "stopped") this.cdp.pin(r.tabId);
            this.schedule(r);
          }
        }
        if (saved.currentTabId != null && this.recs.has(saved.currentTabId)) {
          this.currentTabId = saved.currentTabId;
        }
      }
      this.isLoaded = true;
      if (pruned) await this.persist();
    })();
    return this.loaded;
  }

  /** Serialized snapshot write so concurrent tab operations never overwrite newer state with older state. */
  private persist(): Promise<void> {
    const next = this.persisting.then(async () => {
      const data: PersistedWorkspace = {
        currentTabId: this.currentTabId,
        tabs: [...this.recs.values()],
      };
      await this.kv.set(STORAGE_KEY, data).catch(() => undefined);
    });
    this.persisting = next.catch(() => undefined);
    return next;
  }

  get(tabId: number): TabRecord | undefined {
    return this.recs.get(tabId);
  }

  /** Overlay / session state for a tab (null once released or never attached). */
  stateOf(tabId: number): TabState | null {
    const r = this.recs.get(tabId);
    return r?.attached ? r.state : null;
  }

  isOwned(tabId: number): boolean {
    return this.recs.get(tabId)?.owned === true;
  }

  async ownedIds(): Promise<Set<number>> {
    await this.load();
    const out = new Set<number>();
    for (const r of this.recs.values()) if (r.owned) out.add(r.tabId);
    return out;
  }

  async setCurrent(tabId: number): Promise<void> {
    await this.load();
    if (this.currentTabId !== tabId) {
      this.currentTabId = tabId;
      await this.persist();
    }
  }

  /**
   * Resolves a tab argument. When omitted, picks the agent's current tab or newest still-open owned tab.
   * Never defaults to the tab the user is looking at.
   */
  async resolveTab(arg: unknown): Promise<chrome.tabs.Tab> {
    await this.load();
    if (arg == null || arg === "") {
      const owned = [...this.recs.values()]
        .filter((r) => r.owned)
        .map((r) => r.tabId)
        .reverse();
      const candidates = this.currentTabId != null ? [this.currentTabId, ...owned] : owned;
      for (const id of candidates) {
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

  // ------------------------------------------------------------------ opening tabs in the workspace
  /**
   * Creates a new Vixi-owned tab in the workspace window (background by default), places it directly
   * in the single red "Vixi" tab group, and activates the workspace session on it.
   * Serialized across concurrent opens so parallel `chrome_open` calls never spawn duplicate windows or groups.
   */
  openTab(
    url: string,
    opts: { foreground?: boolean; anchorTabId?: number } = {},
  ): Promise<chrome.tabs.Tab> {
    const run = this.opening.then(() => this.openTabNow(url, opts));
    this.opening = run.catch(() => undefined);
    return run;
  }

  private async openTabNow(
    url: string,
    opts: { foreground?: boolean; anchorTabId?: number } = {},
  ): Promise<chrome.tabs.Tab> {
    await this.load();
    const foreground = opts.foreground === true;
    const anchorId = opts.anchorTabId ?? this.currentTabId ?? undefined;
    const [windows, focused, groups, anchorTab] = await Promise.all([
      chrome.windows.getAll({ populate: true }).catch(() => [] as chrome.windows.Window[]),
      chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null),
      chrome.tabGroups
        ? chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => [])
        : Promise.resolve([]),
      anchorId != null ? chrome.tabs.get(anchorId).catch(() => null) : Promise.resolve(null),
    ]);
    const workspaceWindowIds = new Set<number>();
    const activeSessionWindowIds = new Set<number>();
    for (const g of groups) workspaceWindowIds.add(g.windowId);
    for (const w of windows) {
      if (w.id == null || !w.tabs) continue;
      for (const t of w.tabs) {
        if (t.id == null) continue;
        const rec = this.recs.get(t.id);
        if (!rec) continue;
        if (rec.owned) workspaceWindowIds.add(w.id);
        if (rec.attached) activeSessionWindowIds.add(w.id);
      }
    }
    const targetWindow = pickWorkspaceWindow({
      windows,
      lastFocusedId: focused?.id,
      workspaceWindowIds,
      activeSessionWindowIds,
      anchorWindowId: anchorTab?.windowId,
    });

    let created: chrome.tabs.Tab | null = null;
    try {
      if (targetWindow?.id == null) {
        const w = await chrome.windows.create({ url, focused: foreground });
        created = w?.tabs?.[0] ?? null;
        if (created?.id == null) throw new Error("Chrome did not return the new window tab");
      } else {
        // Place adjacent to an existing Vixi group so the new tab never splits the user's own tabs.
        const groupId = groups.find((g) => g.windowId === targetWindow.id)?.id;
        let insertIndex: number | undefined;
        if (groupId != null && targetWindow.tabs) {
          const lastInGroup = targetWindow.tabs.reduce(
            (acc, t) => (t.groupId === groupId ? Math.max(acc, t.index) : acc),
            -1,
          );
          if (lastInGroup >= 0) insertIndex = lastInGroup + 1;
        }
        created = await chrome.tabs.create(
          agentTabCreateOptions(url, targetWindow.id, foreground, insertIndex),
        );
      }
    } catch (e) {
      throw new ToolError("invalid", `could not open ${url}: ${(e as Error).message}`);
    }

    const id = created.id!;
    this.creatingTabs.add(id);
    try {
      await this.enter(id, { owned: true, focus: foreground });
      await this.setCurrent(id);
    } finally {
      this.creatingTabs.delete(id);
    }
    return created;
  }

  // ------------------------------------------------------------------ entering and leaving a tool call
  /** Throws while the user explicitly holds the tab via Stop or Take over. */
  async assertAllowed(tabId: number): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    if (rec.state === "stopped" && rec.until && this.now() < rec.until) {
      throw new ToolError(
        "user_stopped",
        "The user pressed Stop on this tab. Stop working here and tell them; do not retry unless they ask you to continue.",
      );
    }
    if (rec.state === "takeover" && (!rec.until || this.now() < rec.until)) {
      throw new ToolError(
        "user_took_over",
        "The user took over this tab and is using it. Do not act on it; tell them you are waiting and that they can press 'Hand back to Vixi' when done, or ask them what to do next.",
      );
    }
  }

  /**
   * Called at the start of every tool call that acts on a tab.
   * Ensures the user has not stopped or taken over the tab, attaches the session & overlay,
   * groups Vixi-owned tabs into the red "Vixi" group, and pins the debugger.
   */
  async enter(
    tabId: number,
    opts: { owned?: boolean; focus?: boolean } = {},
  ): Promise<{ attachedNow: boolean }> {
    await this.load();
    await this.assertAllowed(tabId);

    const prev = this.recs.get(tabId);
    const wasAttached = prev?.attached === true;
    const wasIdle = prev?.state === "idle";
    const rec = await this.ensureRecord(tabId, !!opts.owned);

    rec.state = "active";
    rec.attached = true;
    rec.until = undefined;
    rec.lastCall = this.now();
    this.cdp.pin(tabId);
    this.schedule(rec);

    if (!wasAttached && opts.focus) await this.focusTab(tabId);
    if (!wasAttached || wasIdle) await this.pushOverlay(tabId);
    void this.cdp.ensure(tabId);
    if (!wasAttached || wasIdle || opts.owned) await this.persist();
    return { attachedNow: !wasAttached };
  }

  leave(tabId: number): void {
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    rec.lastCall = this.now();
    this.schedule(rec);
  }

  /** Links a running call to a tab so Stop, Take over, or tab close aborts it immediately. */
  link(
    tabId: number | null,
    signal: AbortSignal,
    opts: { abortOnClose?: boolean } = {},
  ): { signal: AbortSignal; done: () => void } {
    const ac = new AbortController();
    const onAbort = () => ac.abort(signal.reason);
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    const entry: LinkedCall = { tabId: tabId ?? -1, ac, abortOnClose: opts.abortOnClose !== false };
    this.linked.add(entry);
    return {
      signal: ac.signal,
      done: () => {
        this.linked.delete(entry);
        signal.removeEventListener("abort", onAbort);
      },
    };
  }

  private abortCalls(tabId: number, err: ToolError, onlyCloseAbortable = false): void {
    for (const l of this.linked) {
      if (l.tabId === tabId && (!onlyCloseAbortable || l.abortOnClose)) l.ac.abort(err);
    }
  }

  private isBusy(tabId: number): boolean {
    for (const l of this.linked) if (l.tabId === tabId) return true;
    return false;
  }

  private schedule(rec: TabRecord): void {
    this.clearTimers(rec.tabId);
    if (!rec.attached) return;
    const sinceCall = this.now() - rec.lastCall;
    const entry: { idle?: ReturnType<typeof setTimeout>; release?: ReturnType<typeof setTimeout> } =
      {};
    if (rec.state === "active") {
      entry.idle = setTimeout(
        () => void (this.isBusy(rec.tabId) || this.setState(rec.tabId, "idle")),
        Math.max(0, IDLE_MS - sinceCall),
      );
    }
    const limit =
      rec.state === "stopped" ? STOP_MS : rec.state === "takeover" ? TAKEOVER_MS : RELEASE_MS;
    entry.release = setTimeout(
      () => void (this.isBusy(rec.tabId) || this.release(rec.tabId, "idle")),
      Math.max(0, limit - sinceCall),
    );
    this.timers.set(rec.tabId, entry);
  }

  private clearTimers(tabId: number): void {
    const t = this.timers.get(tabId);
    if (t?.idle) clearTimeout(t.idle);
    if (t?.release) clearTimeout(t.release);
    this.timers.delete(tabId);
  }

  private async setState(tabId: number, state: TabState): Promise<void> {
    const rec = this.recs.get(tabId);
    if (!rec?.attached || rec.state === state) return;
    if (state === "idle" && rec.state !== "active") return;
    rec.state = state;
    await this.pushOverlay(tabId);
    await this.persist();
  }

  // ------------------------------------------------------------------ explicit user controls (pill buttons)
  async stop(tabId: number): Promise<void> {
    await this.load();
    const rec = await this.ensureRecord(tabId, false);
    rec.state = "stopped";
    rec.attached = true;
    rec.until = this.now() + STOP_MS;
    rec.lastCall = this.now();
    this.schedule(rec);
    this.abortCalls(
      tabId,
      new ToolError(
        "user_stopped",
        "The user pressed Stop on this tab. Stop working here and tell them; do not retry unless they ask you to continue.",
      ),
    );
    this.cdp.unpin(tabId);
    await this.cdp.detach(tabId);
    await this.pushOverlay(tabId);
    await this.persist();
  }

  async takeover(tabId: number): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    rec.state = "takeover";
    rec.until = this.now() + TAKEOVER_MS;
    rec.lastCall = this.now();
    this.schedule(rec);
    this.abortCalls(
      tabId,
      new ToolError(
        "user_took_over",
        "The user took over this tab. Stop acting on it and wait for them to hand it back.",
      ),
    );
    await this.pushOverlay(tabId);
    await this.persist();
  }

  async handback(tabId: number): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    this.cdp.clearBlock(tabId);
    this.cdp.pin(tabId);
    rec.state = "active";
    rec.until = undefined;
    rec.lastCall = this.now();
    this.schedule(rec);
    await this.pushOverlay(tabId);
    await this.persist();
  }

  async dismiss(tabId: number): Promise<void> {
    this.cdp.clearBlock(tabId);
    await this.release(tabId, "dismissed");
  }

  async release(tabId: number, reason = "done"): Promise<void> {
    await this.load();
    this.clearTimers(tabId);
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    // Only Vixi-owned tabs going quietly idle keep the debugger lingering briefly so Chrome's bar does not flash
    // between turns; Stop, Dismiss, Pause and Disconnect detach immediately.
    const linger = rec.owned && reason === "idle" && rec.state !== "stopped";
    this.cdp.unpin(tabId, linger);
    if (!linger) await this.cdp.detach(tabId);
    await this.sendOverlay(tabId, { type: "vixi:overlay", op: "remove" }, false);
    if (rec.owned) {
      rec.attached = false;
      rec.state = "idle";
      rec.until = undefined;
    } else {
      this.recs.delete(tabId);
    }
    await this.persist();
  }

  async releaseAll(reason: string): Promise<void> {
    await this.load();
    for (const rec of [...this.recs.values()]) {
      if (rec.attached) await this.release(rec.tabId, reason);
    }
    await this.cdp.detachAll();
  }

  /** Periodic watchdog sweep: catches timers missed while the MV3 service worker was suspended. */
  async sweep(): Promise<void> {
    await this.load();
    await this.cdp.sweep();
    const t = this.now();
    for (const rec of [...this.recs.values()]) {
      if (!rec.attached || this.isBusy(rec.tabId)) continue;
      const limit =
        rec.state === "stopped" ? STOP_MS : rec.state === "takeover" ? TAKEOVER_MS : RELEASE_MS;
      if (t - rec.lastCall >= limit) await this.release(rec.tabId, "idle");
      else if (rec.state === "active" && t - rec.lastCall >= IDLE_MS) {
        await this.setState(rec.tabId, "idle");
      }
    }
  }

  // ------------------------------------------------------------------ Chrome lifecycle events
  onTabActivated(tabId: number, windowId: number): void {
    if (!this.creatingTabs.has(tabId)) {
      this.userActiveTab.set(windowId, tabId);
    }
  }

  onWindowFocusChanged(windowId: number): void {
    if (windowId !== chrome.windows.WINDOW_ID_NONE && !this.popupWindows.has(windowId)) {
      this.userFocusedWindow = windowId;
    }
  }

  /**
   * Passive guard for child tabs spawned by an actively busy Vixi-owned tab outside an explicit click/press
   * (e.g. delayed JS window.open or evaluate): restores the user's active tab and groups the child tab.
   * Never intercepts links the user clicks themselves while Vixi is idle, stopped, or in takeover.
   */
  async onTabCreated(tab: chrome.tabs.Tab): Promise<void> {
    if (tab.id == null || tab.openerTabId == null) return;
    if (this.creatingTabs.has(tab.id) || this.activeWatchers.has(tab.openerTabId)) return;
    if (!this.isBusy(tab.openerTabId)) return;
    if (this.isLoaded && !this.recs.get(tab.openerTabId)?.owned) return;
    await this.load();
    const opener = this.recs.get(tab.openerTabId);
    if (!opener?.owned || !opener.attached || opener.state !== "active") return;
    if (isBlockedUrl(tab.url) || isBlockedUrl(tab.pendingUrl)) return;
    const prev = this.userActiveTab.get(tab.windowId);
    if (tab.active && prev != null && prev !== tab.id) {
      void chrome.tabs.update(prev, { active: true }).catch(() => undefined);
    }
    await this.enter(tab.id, { owned: true }).catch(() => undefined);
  }

  async onTabRemoved(tabId: number): Promise<void> {
    this.abortCalls(tabId, new ToolError("no_tab", `tab ${tabId} was closed`), true);
    await this.load();
    this.clearTimers(tabId);
    const had = this.recs.delete(tabId);
    const wasCurrent = this.currentTabId === tabId;
    if (wasCurrent) this.currentTabId = null;
    if (had || wasCurrent) await this.persist();
  }

  /** Re-applies the overlay strictly on tracked tabs after navigation; ignores every user tab immediately. */
  async onTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo): Promise<void> {
    if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
    if (this.isLoaded && !this.recs.get(tabId)?.attached) return;
    await this.load();
    if (!this.recs.get(tabId)?.attached) return;
    await this.pushOverlay(tabId);
  }

  /** Reply to overlay resync (`vixi:hello`): returns current state only for attached tabs. */
  hello(tabId: number): OverlayMsg | null {
    const rec = this.recs.get(tabId);
    return rec?.attached ? this.msgFor(rec) : null;
  }

  // ------------------------------------------------------------------ popup capture & focus protection
  /**
   * Watches for popups / `target="_blank"` tabs opened while an action runs on `openerId`.
   * Attributes both direct-opener tabs and Chrome's mis-attributed background-tab popups (via CDP
   * `Page.windowOpen` URL matching + 1-for-1 credit), restores the user's active tab and focused window
   * immediately, and never touches tabs opened by the user themselves.
   */
  watchPopups(openerId: number): PopupWatcher {
    const seen: chrome.tabs.Tab[] = [];
    const shown = new Map<number, number>();
    let openerWindow: number | undefined;
    let prevFocusedWindow: number | undefined = this.userFocusedWindow ?? undefined;

    const ready = Promise.all([
      chrome.tabs
        .get(openerId)
        .then(async (o) => {
          openerWindow = o.windowId;
          const [sel] = await chrome.tabs.query({ active: true, windowId: o.windowId });
          if (sel?.id != null) shown.set(o.windowId, sel.id);
        })
        .catch(() => undefined),
      chrome.windows
        ?.getLastFocused?.()
        .then((w) => {
          if (w?.id != null) prevFocusedWindow = w.id;
        })
        .catch(() => undefined),
    ]).then(() => undefined);

    const windowOpens: Array<{ url: string; used: boolean }> = [];
    let uncreditedDirect = 0;
    const pending: chrome.tabs.Tab[] = [];
    const created = new Set<number>();

    const claimCredit = (tab: chrome.tabs.Tab): boolean => {
      const targetUrl = tabUrl(tab);
      const exact =
        targetUrl && targetUrl !== "about:blank"
          ? windowOpens.find((w) => !w.used && w.url && w.url === targetUrl)
          : undefined;
      const credit = exact ?? windowOpens.find((w) => !w.used);
      if (!credit) return false;
      credit.used = true;
      return true;
    };

    const adopt = (t: chrome.tabs.Tab) => {
      seen.push(t);
      if (t.windowId !== openerWindow) this.popupWindows.add(t.windowId);
      void ready.then(() => {
        const prev = shown.get(t.windowId);
        if (t.active && prev != null && prev !== t.id) {
          void chrome.tabs.update(prev, { active: true }).catch(() => undefined);
        } else if (
          t.windowId !== openerWindow &&
          prevFocusedWindow != null &&
          prevFocusedWindow !== t.windowId
        ) {
          // A `window.open(..., "popup")` opened a new window and stole OS focus: give focus back to the user's window.
          void chrome.windows
            ?.update?.(prevFocusedWindow, { focused: true })
            .catch(() => undefined);
        }
      });
    };

    const viaUserTab = (t: chrome.tabs.Tab) =>
      t.openerTabId != null &&
      t.windowId === openerWindow &&
      shown.get(t.windowId) === t.openerTabId;

    const isForeignPopup = (t: chrome.tabs.Tab) =>
      openerWindow != null && t.windowId !== openerWindow && t.openerTabId == null;

    const onCreated = (t: chrome.tabs.Tab) => {
      if (t.id == null) return;
      created.add(t.id);
      if (t.openerTabId === openerId) {
        // Consume a matching CDP windowOpen credit (now or when it arrives) so it cannot also claim a user tab.
        if (!claimCredit(t)) uncreditedDirect++;
        return adopt(t);
      }
      if ((viaUserTab(t) || isForeignPopup(t)) && claimCredit(t)) {
        return adopt(t);
      }
      pending.push(t);
    };

    const drain = () => {
      for (const t of pending.splice(0)) onCreated(t);
    };

    const onActivated = (a: chrome.tabs.OnActivatedInfo) => {
      if (!created.has(a.tabId)) shown.set(a.windowId, a.tabId);
    };

    const stopCdp = this.cdp.listen((tabId, method, params) => {
      if (tabId !== openerId || method !== "Page.windowOpen") return;
      if (uncreditedDirect > 0) {
        uncreditedDirect--;
        return;
      }
      windowOpens.push({ url: typeof params.url === "string" ? params.url : "", used: false });
      drain();
    });

    this.activeWatchers.add(openerId);
    chrome.tabs.onCreated.addListener(onCreated);
    chrome.tabs.onActivated?.addListener(onActivated);

    const stop = () => {
      this.activeWatchers.delete(openerId);
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.tabs.onActivated?.removeListener(onActivated);
      stopCdp();
      for (const s of seen) this.popupWindows.delete(s.windowId);
    };

    return {
      ready,
      stop,
      collect: async (settleMs = 700, signal) => {
        try {
          if (settleMs > 0) await sleep(settleMs, signal);
          else if (signal?.aborted) throw signal.reason;
          await ready;
        } finally {
          stop();
        }
        drain();
        const out: Array<{ tab: string; url: string; title: string }> = [];
        for (const s of seen) {
          const t = await chrome.tabs.get(s.id!).catch(() => null);
          if (!t || t.id == null) continue;
          if (isBlockedUrl(t.url) || isBlockedUrl(t.pendingUrl)) continue;
          await this.enter(t.id, { owned: true }).catch(() => undefined);
          out.push({ tab: String(t.id), url: redactUrl(tabUrl(t)), title: t.title ?? "" });
        }
        return out;
      },
    };
  }

  // ------------------------------------------------------------------ adoption & serialized grouping
  private ensureRecord(tabId: number, owned: boolean): Promise<TabRecord> {
    const existing = this.recs.get(tabId);
    if (existing) {
      if (owned && !existing.owned) {
        existing.owned = true;
        void chrome.tabs
          .get(tabId)
          .then((t) => this.groupOwnedTab(t))
          .catch(() => undefined);
      }
      return Promise.resolve(existing);
    }
    let inflight = this.entering.get(tabId);
    if (!inflight) {
      inflight = this.createRecord(tabId, owned).finally(() => this.entering.delete(tabId));
      this.entering.set(tabId, inflight);
    }
    return inflight;
  }

  private async createRecord(tabId: number, owned: boolean): Promise<TabRecord> {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new ToolError("no_tab", `no tab ${tabId}`);
    }
    const rec: TabRecord = {
      tabId,
      owned,
      state: "active",
      attached: true,
      lastCall: this.now(),
    };
    this.recs.set(tabId, rec);
    // Only Vixi-owned tabs join the red "Vixi" tab group; user tabs stay where the user put them.
    if (owned) await this.groupOwnedTab(tab);
    return rec;
  }

  /** Serialized per window so parallel opens never create duplicate "Vixi" groups. */
  private groupOwnedTab(tab: chrome.tabs.Tab): Promise<void> {
    if (!chrome.tabGroups || !chrome.tabs.group || tab.id == null || tab.pinned) {
      return Promise.resolve();
    }
    const winId = tab.windowId;
    const prev = this.groupingByWindow.get(winId) ?? Promise.resolve();
    const next = prev
      .then(() => this.groupNow(tab.id!, winId))
      .catch(() => undefined)
      .finally(() => {
        if (this.groupingByWindow.get(winId) === next) this.groupingByWindow.delete(winId);
      });
    this.groupingByWindow.set(winId, next);
    return next;
  }

  private async groupNow(tabId: number, windowId: number): Promise<void> {
    try {
      const current = await chrome.tabs.get(tabId);
      const existing = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE });
      const gid = existing[0]?.id;
      if (gid != null && current.groupId === gid) return;
      const groupId =
        gid != null
          ? await chrome.tabs.group({ tabIds: [tabId], groupId: gid })
          : await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      if (gid == null) {
        await chrome.tabGroups.update(groupId, {
          title: GROUP_TITLE,
          color: GROUP_COLOR,
          collapsed: false,
        });
      }
    } catch {
      /* popup/app windows cannot hold tab groups, or tab closed */
    }
  }

  async focusTab(tabId: number): Promise<void> {
    try {
      const t = await chrome.tabs.get(tabId);
      if (!t.active) await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(t.windowId, { focused: true }).catch(() => undefined);
    } catch {
      /* tab closed */
    }
  }

  // ------------------------------------------------------------------ in-page indicator (per-tab only)
  private msgFor(rec: TabRecord): OverlayMsg {
    return { type: "vixi:overlay", op: "set", state: rec.state };
  }

  async pushOverlay(tabId: number): Promise<void> {
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    await this.sendOverlay(tabId, this.msgFor(rec), true);
  }

  async lock(tabId: number, locked: boolean): Promise<void> {
    await this.load();
    if (locked && !this.recs.get(tabId)?.attached) return;
    await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "interactive", interactive: !locked },
      false,
    );
  }

  async cursor(tabId: number, m: Omit<OverlayMsg, "type" | "op">): Promise<number> {
    const rec = this.recs.get(tabId);
    if (!rec?.attached || rec.state !== "active") return 0;
    const msg: OverlayMsg = { type: "vixi:overlay", op: "cursor", ...m };
    let r = (await this.sendOverlay(tabId, msg, false)) as
      { ok?: boolean; ms?: unknown } | undefined;
    if (!r) {
      // Page navigated or reloaded before overlay was mounted: inject & restore state, then show cursor.
      await this.pushOverlay(tabId);
      r = (await this.sendOverlay(tabId, msg, false)) as { ok?: boolean; ms?: unknown } | undefined;
    }
    return typeof r?.ms === "number" && r.ms > 0 ? r.ms : 0;
  }

  async handoff(tabId: number, open: boolean, message?: string): Promise<void> {
    await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "handoff", open, ...(message ? { message } : {}) },
      open,
    );
  }

  async hide(tabId: number, hidden: boolean): Promise<void> {
    if (!this.recs.get(tabId)?.attached) return;
    await this.sendOverlay(tabId, { type: "vixi:overlay", op: hidden ? "hide" : "show" }, false);
  }

  private async bounded<T>(p: Promise<T>, ms = 700): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("overlay: page did not answer")), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendOverlay(tabId: number, msg: OverlayMsg, inject: boolean): Promise<unknown> {
    try {
      return await this.bounded(chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }));
    } catch (e) {
      if (!inject || /did not answer/.test((e as Error)?.message ?? "")) return undefined;
      try {
        await this.bounded(
          chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            world: "ISOLATED",
            files: [OVERLAY_FILE],
          }),
          1500,
        );
        return await this.bounded(chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }));
      } catch {
        /* restricted page (chrome://, web store) or blocked */
      }
      return undefined;
    }
  }
}
