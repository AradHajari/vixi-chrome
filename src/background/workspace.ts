// Every tab Vixi works in has one record here, and this file is the only one that changes it: who opened the tab, whether
// Vixi may act on it (active / idle / takeover / stopped), where new tabs open, and what the page shows about it.
//
//   - A tab Vixi opened (`owned`) opens in the background and joins the red "Vixi" group of one window.
//   - A tab the user opened is worked in only when the agent names it. It keeps its group and its place.
//   - The indicator is injected into the tabs in this list and no others.
//   - State changes happen before the first await of a method, so a call that arrives in between sees the new state.
import { redactUrl } from "../shared/redact";
import { ToolError } from "./dispatcher";
import type { KV } from "./store";
import type { CdpManager } from "./tools/cdp";
import { isBlockedUrl } from "./tools/policy";
import { afterDrag, isTabsLocked, parseTabId, sleep, tabUrl } from "./tools/tabs";
import type { Area, OverlayMsg, OverlayState } from "../page/overlay";
import { LABEL_MS, cursorWords } from "../page/overlay-i18n";
import type { Edge } from "../shared/edge";

export const GROUP_TITLE = "Vixi";
export const GROUP_COLOR = "red" as const;
export const IDLE_MS = 15_000;
export const RELEASE_MS = 90_000;
/** A spare tab (TabRecord.spare) that its agent has not used for this long is closed once that has gone on to another. */
export const CLOSE_MS = 5 * 60_000;
/**
 * After this long the agent's last one is closed too, and any tab that is not spare leaves the group. Chrome saves a group
 * that is still there when its window closes, and every one of them would stay in the user's bookmarks bar.
 */
export const UNGROUP_MS = 30 * 60_000;
export const STOP_MS = 120_000;
export const TAKEOVER_MS = 15 * 60_000;
export const OVERLAY_FILE = "page/overlay.js";
/** About what the cursor takes to where an action is. */
const GLIDE_MS = 400;
/** The longest a status is taken to last that nobody has ended or said again. */
const STATUS_MAX_MS = 10_000;
/** The bar and the cursor fade back in after a picture (page/overlay.ts). */
const FADE_IN_MS = 200;

const STORAGE_KEY = "vixiWorkspace";
/** How many of the tabs that Vixi closed by itself it can still name. */
const MAX_CLOSED = 50;

export type TabState = OverlayState;

export interface TabRecord {
  tabId: number;
  /** Vixi opened this tab, or one of its tabs did. */
  owned: boolean;
  state: TabState;
  /** Vixi is using the tab: it shows the indicator and the debugger is held. An owned tab keeps its record after that ends. */
  attached: boolean;
  lastCall: number;
  /** Expiry timestamp (ms) for "stopped" or "takeover". */
  until?: number;
  /**
   * Nobody would miss it: an agent opened it in the background and has only read there, so its address brings back the same,
   * and the user has not been there. Once lost this never comes back (`keep`).
   */
  spare?: boolean;
  /** The agent session that used it last. An older server does not say. */
  session?: string;
  /** When that last went well. */
  usedAt?: number;
  /** The group that Vixi has put it in. */
  groupId?: number;
  /** Not in the group: it has left it (UNGROUP_MS), or the user was dragging a tab. The next call puts it there. */
  loose?: boolean;
}

interface PersistedWorkspace {
  currentTabId: number | null;
  tabs: TabRecord[];
  closed?: Closed[];
  strays?: Strays;
}

/** A tab that Vixi closed by itself, where it was, and whether that is all of the address. */
type Closed = [tabId: number, url: string, isWhole: boolean];

/** The tabs that were in the group when the browser or the extension started: nobody knows any more what they are for. */
interface Strays {
  since: number;
  tabIds: number[];
}

interface EnterOptions {
  focus?: boolean;
  session?: string;
  /** Vixi opens this tab just now, or one of its tabs has. */
  opened?: chrome.tabs.Tab;
  spare?: boolean;
}

interface OpenOptions {
  foreground?: boolean;
  anchorTabId?: number;
  signal?: AbortSignal;
  session?: string;
}

interface LinkedCall {
  tabId: number;
  ac: AbortController;
  abortOnClose: boolean;
}

const userStopped = () =>
  new ToolError(
    "user_stopped",
    "The user pressed Stop on this tab. Stop working here and tell them; do not retry unless they ask you to continue.",
  );

export interface PopupWatcher {
  /** Await before acting: the user's selected tab and window have to be known before a popup takes them over. */
  ready: Promise<void>;
  stop: () => void;
  /** How many it has caught so far. */
  caught: () => number;
  /**
   * After `settleMs`, stops watching, takes the popups into the workspace and describes them. Rejects without taking them if
   * `signal` aborts. Every watcher must end in this or in stop().
   */
  collect: (
    settleMs: number,
    signal?: AbortSignal,
  ) => Promise<Array<{ tab: string; url: string; title: string }>>;
}

/**
 * The window a new tab opens in; incognito, popup and app windows never qualify.
 *   1. One that already holds Vixi tabs.
 *   2. Otherwise one Vixi is working in, such as the window of the user's tab the agent was asked to use.
 *   3. Otherwise the window the user focused last.
 * Among several in one tier, the window of the agent's current tab (`anchorWindowId`) wins, then the last focused.
 * undefined: there is no window to use, and the caller opens one.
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

/** Selects the user's tab `prev` again after a page put the new tab `opened` in front of it. */
async function showInstead(prev: number, opened: number): Promise<void> {
  let waited = false;
  await afterDrag(async () => {
    // After a wait the user may be looking at something else.
    if (waited && !(await chrome.tabs.get(opened)).active) return;
    waited = true;
    await chrome.tabs.update(prev, { active: true });
  }).catch(() => undefined);
}

/** While the user drags a tab, Chrome may not say. */
const isGone = (tabId: number) =>
  chrome.tabs.get(tabId).then(
    () => false,
    (e: unknown) => !isTabsLocked(e),
  );

/** null: there is no such tab. */
const find = (tabId: number): Promise<chrome.tabs.Tab | null> =>
  afterDrag(() => chrome.tabs.get(tabId)).catch((e: unknown) => {
    if (isTabsLocked(e)) throw e;
    return null;
  });

export class Workspace {
  private recs = new Map<number, TabRecord>();
  private currentTabId: number | null = null;
  private closed: Closed[] = [];
  /** A spare tab is being closed. */
  private closing: Promise<void> = Promise.resolve();
  /** undefined: not looked for yet. */
  private strays?: Strays;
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
  /** The selected tab of each window, to go back to when a page Vixi drives opens a tab on its own. */
  private selectedTab = new Map<number, number>();
  /** Counts how often a tab has changed hands: the user took it or gave it back, or Vixi let go of it. */
  turns = 0;
  /** Until when the bar and the cursor make way for a picture, or are just coming back. */
  private bareUntil = new Map<number, number>();
  /** Where the agent's cursor is in each tab: on the next page that loads it goes on from there. */
  private cursorAt = new Map<number, { x: number; y: number }>();
  /** What an agent is doing in each tab, as the page says it, and until when that counts: for that one's live preview. */
  private said = new Map<number, { words: string; session: string | undefined; until: number }>();

  constructor(
    private kv: KV,
    private cdp: CdpManager,
    private now: () => number = Date.now,
    /** Who has which tab may have changed. */
    private changed: () => void = () => undefined,
  ) {}

  /** Chrome stops an idle service worker at any time; the records outlive it in chrome.storage.session. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const saved = await this.kv.get<PersistedWorkspace>(STORAGE_KEY).catch(() => undefined);
      let pruned = false;
      this.closed = saved?.closed ?? [];
      this.strays = saved?.strays;
      if (saved && Array.isArray(saved.tabs)) {
        for (const r of saved.tabs) {
          if (await isGone(r.tabId)) {
            pruned = true;
            continue;
          }
          this.recs.set(r.tabId, r);
          if (r.attached) {
            if (r.state !== "stopped" && r.state !== "takeover") this.cdp.pin(r.tabId);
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

  /** Writes one at a time, each taking its snapshot when it starts, so an older state never lands on a newer one. */
  private save(): Promise<void> {
    const next = this.persisting.then(async () => {
      const data: PersistedWorkspace = {
        currentTabId: this.currentTabId,
        tabs: [...this.recs.values()],
        ...(this.closed.length ? { closed: this.closed } : {}),
        ...(this.strays ? { strays: this.strays } : {}),
      };
      await this.kv.set(STORAGE_KEY, data).catch(() => undefined);
    });
    this.persisting = next.catch(() => undefined);
    return next;
  }

  /** Saves what may have changed who has which tab. */
  private persist(): Promise<void> {
    this.changed();
    return this.save();
  }

  get(tabId: number): TabRecord | undefined {
    return this.recs.get(tabId);
  }

  /** null: Vixi is not using the tab. */
  stateOf(tabId: number): TabState | null {
    const r = this.recs.get(tabId);
    return r?.attached ? r.state : null;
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
   * The tab a call names, else the current one. If that has gone there is no other in its place: what is meant for one tab,
   * such as a text for a form, must not end up in another. Never the tab the user is looking at.
   */
  async resolveTab(arg: unknown): Promise<chrome.tabs.Tab> {
    if (!this.isLoaded) await this.load();
    const meant = arg == null || arg === "" ? this.currentTabId : arg;
    this.touch(meant);
    await this.closing;
    if (meant == null)
      throw new ToolError(
        "no_tab",
        "no tab given, and there is no current one: open one with chrome_open, or pass `tab` (from chrome_tabs) to work in one that is open",
      );
    const id = parseTabId(meant);
    if (id == null) throw new ToolError("no_tab", `bad tab id ${JSON.stringify(arg)}`);
    const tab = await find(id);
    if (tab) return tab;
    const [, url, isWhole] = this.closed.find(([tabId]) => tabId === id) ?? [];
    const why = url
      ? `Vixi closed it, as it had only been read and was not used for a while. Its page can be opened again with chrome_open: ${url}${isWhole ? "" : " (parts of the address are left out here)"}`
      : "it may have been closed; list tabs again";
    // Not "no tab 7": then a server up to 1.5.1 would try an older one of the session's.
    throw new ToolError("no_tab", `tab ${id} is not there: ${why}`);
  }

  // ------------------------------------------------------------------ opening tabs in the workspace
  /** Opens a tab in the workspace window. One at a time: parallel opens would each find no window or group and make one. */
  openTab(url: string, opts: OpenOptions = {}): Promise<chrome.tabs.Tab> {
    const run = this.opening.then(() => this.openTabNow(url, opts));
    this.opening = run.catch(() => undefined);
    return run;
  }

  private async openTabNow(url: string, opts: OpenOptions): Promise<chrome.tabs.Tab> {
    await this.load();
    const foreground = opts.foreground === true;
    const anchorId = opts.anchorTabId ?? this.currentTabId ?? undefined;
    // Each try looks for the window again: what the user drags may be one of them.
    const created = await afterDrag(
      () => this.createTab(url, foreground, anchorId),
      opts.signal,
    ).catch((e: Error) => {
      if (e instanceof ToolError) throw e;
      throw new ToolError("invalid", `could not open ${url}: ${e.message}`);
    });
    const { session } = opts;
    const spare = !created.active;
    await this.enter(created.id!, { opened: created, focus: foreground, spare, session });
    await this.setCurrent(created.id!);
    return created;
  }

  /** Closes a tab whose call has ended before the agent could know of it, unless the user has been there. */
  async discard(tabId: number): Promise<void> {
    await afterDrag(async () => {
      const rec = this.recs.get(tabId);
      if (rec?.spare && (await this.untouched(rec)) && rec.spare) await chrome.tabs.remove(tabId);
    }).catch(() => undefined);
  }

  private async createTab(
    url: string,
    foreground: boolean,
    anchorId: number | undefined,
  ): Promise<chrome.tabs.Tab> {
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

    if (targetWindow?.id == null) {
      const w = await chrome.windows.create({ url, focused: foreground });
      const created = w?.tabs?.[0];
      if (created?.id == null) throw new Error("Chrome did not return the new window tab");
      return created;
    }
    // Right after the visible group's last tab. Chrome's default place is next to the selected tab, among the user's own.
    const visibleGroupIds = new Set(
      (targetWindow.tabs ?? [])
        .map((t) => t.groupId)
        .filter((g): g is number => g != null && g >= 0),
    );
    const groupId = groups.find(
      (g) => g.windowId === targetWindow.id && visibleGroupIds.has(g.id),
    )?.id;
    let insertIndex: number | undefined;
    if (groupId != null && targetWindow.tabs) {
      const lastInGroup = targetWindow.tabs.reduce(
        (acc, t) => (t.groupId === groupId ? Math.max(acc, t.index) : acc),
        -1,
      );
      if (lastInGroup >= 0) insertIndex = lastInGroup + 1;
    }
    return chrome.tabs.create({
      url,
      windowId: targetWindow.id,
      active: foreground,
      ...(insertIndex != null ? { index: insertIndex } : {}),
    });
  }

  // ------------------------------------------------------------------ entering and leaving a tool call
  /** Throws while the user has the tab: they pressed Stop or Take over. */
  async assertAllowed(tabId: number): Promise<void> {
    await this.load();
    this.refuseIfHeld(this.recs.get(tabId));
  }

  private refuseIfHeld(rec: TabRecord | undefined): void {
    if (!rec?.attached || !rec.until || this.now() >= rec.until) return;
    if (rec.state === "stopped") throw userStopped();
    if (rec.state === "takeover")
      throw new ToolError(
        "user_took_over",
        "The user took over this tab and is using it. Do not act on it; tell them you are waiting and that they can press 'Hand back to Vixi' when done, or ask them what to do next.",
      );
  }

  /** Every tool call on a tab starts here: refuses while the user has the tab, then shows the indicator and holds the debugger. */
  async enter(tabId: number, opts: EnterOptions = {}): Promise<{ attachedNow: boolean }> {
    await this.load();
    const prev = this.recs.get(tabId);
    const wasAttached = prev?.attached === true;
    const wasIdle = prev?.state === "idle";
    const rec = await this.ensureRecord(tabId, opts.opened, opts.spare);
    this.refuseIfHeld(rec);

    rec.state = "active";
    rec.attached = true;
    rec.until = undefined;
    rec.lastCall = this.now();
    if (prev && prev.session !== opts.session) {
      this.keep(tabId); // whoever opened it may come back to it
      rec.usedAt = undefined;
    }
    rec.session = opts.session;
    this.cdp.pin(tabId);
    this.schedule(rec);

    if (!wasAttached && opts.focus) await this.focusTab(tabId);
    if (!wasAttached || wasIdle) await this.pushOverlay(tabId);
    void this.cdp.ensure(tabId);
    if (!wasAttached || wasIdle || opts.opened) await this.persist();
    return { attachedNow: !wasAttached };
  }

  /** A call of that session is over, and `isOk` if it went well. */
  leave(tabId: number, session?: string, isOk = false): void {
    const rec = this.recs.get(tabId);
    if (!rec?.attached || rec.until) return; // a hold runs from the moment the user pressed the button
    rec.lastCall = this.now();
    if (isOk && rec.session === session) rec.usedAt = rec.lastCall;
    this.schedule(rec);
    void this.save();
  }

  /** Ties a running call to its tab, so that Stop, Take over or closing the tab ends it at once. */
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

  /** A call is running in the tab. */
  isBusy(tabId: number): boolean {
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

  /** What the agent did there last is over, also for the live preview. */
  private changeHands(tabId: number): void {
    this.turns++;
    this.said.delete(tabId);
  }

  // ------------------------------------------------------------------ explicit user controls (pill buttons)
  async stop(tabId: number): Promise<void> {
    await this.load();
    const rec = await this.ensureRecord(tabId);
    this.changeHands(tabId);
    rec.state = "stopped";
    rec.attached = true;
    rec.until = this.now() + STOP_MS;
    rec.lastCall = this.now();
    this.schedule(rec);
    this.abortCalls(tabId, userStopped());
    this.cdp.unpin(tabId);
    await this.cdp.detach(tabId);
    await this.pushOverlay(tabId);
    await this.persist();
  }

  async takeover(tabId: number): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    this.changeHands(tabId);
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
    // It is the user's tab now: no debugger, and none of the focus emulation that came with it. The next call attaches again.
    this.cdp.unpin(tabId);
    await this.cdp.detach(tabId);
    await this.pushOverlay(tabId);
    await this.persist();
  }

  async handback(tabId: number): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    if (!rec?.attached) return;
    this.changeHands(tabId);
    this.cdp.clearBlock(tabId);
    this.cdp.pin(tabId);
    rec.state = "active";
    rec.until = undefined;
    rec.lastCall = this.now();
    this.schedule(rec);
    // For the live preview: it is the agent's again before the next call.
    void this.cdp.ensure(tabId);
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
    this.changeHands(tabId);
    // A tab Vixi opened that merely went quiet keeps the debugger a little longer (cdp.ts, WORK_IDLE_MS); Stop, Dismiss,
    // Pause and Disconnect let go at once.
    const linger = rec.owned && reason === "idle" && rec.state !== "stopped";
    rec.attached = false;
    rec.state = "idle";
    rec.until = undefined;
    if (!rec.owned) this.recs.delete(tabId);
    this.cdp.unpin(tabId, linger);
    if (!linger) await this.cdp.detach(tabId);
    // A call may have started on the tab during the detach: the indicator is then its own.
    if (!this.recs.get(tabId)?.attached)
      await this.sendOverlay(tabId, { type: "vixi:overlay", op: "remove" });
    await this.persist();
  }

  async releaseAll(reason: string): Promise<void> {
    await this.load();
    for (const rec of [...this.recs.values()]) {
      if (rec.attached) await this.release(rec.tabId, reason);
    }
    await this.cdp.detachAll();
  }

  /** Vixi is using a tab, or the user has just stopped it or taken over. */
  get inUse(): boolean {
    return [...this.recs.values()].some((r) => r.attached);
  }

  /**
   * Twice a minute: does what the timers of a service worker that was stopped meanwhile would have done, and tidies up as long
   * as `isOn` (the browser is connected and not paused).
   */
  async sweep(isOn: () => boolean): Promise<void> {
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
    await this.tidy(isOn);
  }

  // ------------------------------------------------------------------ tabs that nobody uses any more
  /** Something was done in the tab that its address may not bring back, or the user has been there: Vixi never closes it. */
  keep(tabId: number): void {
    const rec = this.recs.get(tabId);
    if (!rec?.spare) return;
    rec.spare = undefined;
    void this.save();
  }

  isSpare(tabId: number): boolean {
    return !!this.recs.get(tabId)?.spare;
  }

  /** A call is about to use the tab, so it is not unused. */
  touch(tab: unknown): void {
    const rec = this.recs.get(parseTabId(tab) ?? -1);
    if (rec && !rec.until) rec.lastCall = this.now();
  }

  /**
   * What fails, as while the user drags a tab, has its turn again in the next sweep. A call, the user or Pause may come
   * whenever Chrome is asked something: whether a tab may be touched is looked at right before that, with no wait between.
   */
  private async tidy(isOn: () => boolean): Promise<void> {
    // One that has gone without a word is nobody's last tab.
    for (const id of [...this.recs.keys()]) if (await isGone(id)) await this.onTabRemoved(id);

    for (const rec of [...this.recs.values()]) {
      // An older server does not say whose a tab is.
      const mayClose = rec.spare && rec.session !== undefined;
      await (mayClose ? this.close(rec, isOn) : this.ungroup(rec, isOn)).catch(() => undefined);
    }
    await this.ungroupStrays(isOn).catch(() => undefined);
  }

  private isUnused(rec: TabRecord, ms: number): boolean {
    return !rec.attached && !this.isBusy(rec.tabId) && this.now() - rec.lastCall >= ms;
  }

  /** It is spare, and its agent has gone on to another one a while ago, or used none at all for longer. */
  private isOver(rec: TabRecord): boolean {
    const isNewer = (r: TabRecord) =>
      r.owned && r.session === rec.session && (r.usedAt ?? 0) > (rec.usedAt ?? 0);
    const isLast = ![...this.recs.values()].some(isNewer);
    return !!rec.spare && this.isUnused(rec, isLast ? UNGROUP_MS : CLOSE_MS);
  }

  /** Its page cannot ask to stay open: Chrome lets it do so only once somebody has clicked or typed there. */
  private async close(rec: TabRecord, isOn: () => boolean): Promise<void> {
    const { tabId } = rec;
    if (!isOn() || !this.isOver(rec)) return;
    const tab = await this.untouched(rec);
    if (!tab) return this.keep(tabId);
    if (!isOn() || !this.isOver(rec)) return;
    const url = tabUrl(tab);
    const shown = redactUrl(url);
    const closing = chrome.tabs.remove(tabId).then(() => {
      this.closed = [...this.closed.slice(1 - MAX_CLOSED), [tabId, shown, shown === url]];
    });
    // Whoever is told that there is no such tab is also told why.
    this.closing = closing.catch(() => undefined);
    await closing;
    await this.onTabRemoved(tabId);
    // Chrome has said so before, and what was saved then did not have the address.
    await this.save();
  }

  private async ungroup(rec: TabRecord, isOn: () => boolean): Promise<void> {
    const mayLeave = () => isOn() && rec.owned && !rec.loose && this.isUnused(rec, UNGROUP_MS);
    if (!mayLeave() || !(await this.inPlace(rec)) || !mayLeave()) return;
    rec.loose = true;
    try {
      await chrome.tabs.ungroup(rec.tabId);
    } catch {
      rec.loose = undefined;
    }
    await this.persist();
  }

  /** The tab, if it still is in the group that Vixi has put it in, and the user has not given that another name. */
  private async inPlace({ tabId, groupId }: TabRecord): Promise<chrome.tabs.Tab | null> {
    if (groupId === undefined) return null;
    const { title } = await chrome.tabGroups.get(groupId);
    // Last: the user may move it meanwhile.
    const tab = await chrome.tabs.get(tabId);
    return title === GROUP_TITLE && tab.groupId === groupId ? tab : null;
  }

  /** The tab, if there is no sign of the user in it. */
  private async untouched(rec: TabRecord): Promise<chrome.tabs.Tab | null> {
    const tab = await (chrome.tabGroups ? this.inPlace(rec) : chrome.tabs.get(rec.tabId));
    return tab && !tab.active && !tab.pinned && !tab.audible ? tab : null;
  }

  /** The group outlives the records when the browser or the extension restarts, and its tabs would stay in it for good. */
  private async ungroupStrays(isOn: () => boolean): Promise<void> {
    const { strays } = this;
    if (strays && (!strays.tabIds.length || this.now() - strays.since < UNGROUP_MS)) return;
    const mine = { title: GROUP_TITLE, color: GROUP_COLOR };
    const groups = (await chrome.tabGroups?.query(mine)) ?? [];
    const tabs = await Promise.all(groups.map(({ id }) => chrome.tabs.query({ groupId: id })));
    const inGroup = tabs.flatMap((all) => all.map((tab) => tab.id!));
    if (!isOn()) return;
    if (!strays) {
      const tabIds = inGroup.filter((id) => !this.recs.get(id)?.owned);
      this.strays = { since: this.now(), tabIds };
    } else {
      // One that a call works in has its turn later.
      const [now, later]: [number[], number[]] = [[], []];
      for (const id of strays.tabIds) (this.recs.has(id) ? later : now).push(id);
      const leaving = now.filter((id) => inGroup.includes(id));
      if (leaving.length) await chrome.tabs.ungroup(leaving as [number, ...number[]]);
      strays.tabIds = later;
    }
    await this.save();
  }

  // ------------------------------------------------------------------ Chrome lifecycle events
  onTabActivated(tabId: number, windowId: number): void {
    this.selectedTab.set(windowId, tabId);
    if (this.isLoaded) this.keep(tabId);
    else void this.load().then(() => this.keep(tabId));
  }

  /**
   * A tab opened by a page while a call runs in it, whatever the call (watchPopups covers clicks and key presses more closely).
   * It joins the workspace, and the user's tab is selected again. Between calls, a new tab is the user's own.
   */
  async onTabCreated(tab: chrome.tabs.Tab): Promise<void> {
    if (tab.id == null || tab.openerTabId == null) return;
    if (!this.isBusy(tab.openerTabId)) return;
    if (this.isLoaded && !this.recs.get(tab.openerTabId)?.owned) return;
    await this.load();
    const opener = this.recs.get(tab.openerTabId);
    if (!opener?.owned || !opener.attached || opener.state !== "active") return;
    if (isBlockedUrl(tab.url) || isBlockedUrl(tab.pendingUrl)) return;
    const prev = this.selectedTab.get(tab.windowId);
    if (tab.active && prev != null && prev !== tab.id) {
      void showInstead(prev, tab.id);
    }
    await this.enter(tab.id, { opened: tab, session: opener.session }).catch(() => undefined);
  }

  async onTabRemoved(tabId: number): Promise<void> {
    this.abortCalls(tabId, new ToolError("no_tab", `tab ${tabId} was closed`), true);
    await this.load();
    this.clearTimers(tabId);
    this.cursorAt.delete(tabId);
    this.said.delete(tabId);
    this.bareUntil.delete(tabId);
    const had = this.recs.delete(tabId);
    const wasCurrent = this.currentTabId === tabId;
    if (wasCurrent) this.currentTabId = null;
    if (had || wasCurrent) await this.persist();
  }

  /** A page loaded in a tab Vixi is using: show the indicator again. Runs for every tab in Chrome, so it leaves early. */
  async onTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo): Promise<void> {
    const { pinned, audible, groupId } = changeInfo;
    // It may all be over by the next sweep: a sound, or the user has pinned or moved it and puts it back.
    if (pinned || audible || groupId !== undefined) {
      if (!this.isLoaded) await this.load();
      // Before Vixi has put it in a group, Chrome may do so by itself, and says so.
      const own = this.recs.get(tabId)?.groupId;
      const isMoved = groupId !== undefined && own !== undefined && groupId !== own;
      if (pinned || audible || isMoved) this.keep(tabId);
    }
    if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
    if (this.isLoaded && !this.recs.get(tabId)?.attached) return;
    await this.load();
    if (!this.recs.get(tabId)?.attached) return;
    await this.pushOverlay(tabId);
  }

  /** What a page's indicator should show, when it asks (`vixi:hello`). */
  hello(tabId: number): OverlayMsg | null {
    const rec = this.recs.get(tabId);
    return rec?.attached ? this.msgFor(rec) : null;
  }

  // ------------------------------------------------------------------ popup capture & focus protection
  /**
   * Catches the tabs and windows an action in `openerId` opens, and gives the user their tab or window back.
   *
   * `openerTabId` alone cannot tell whose tab it is: for a click in a background tab Chrome often names the window's selected
   * tab, which is the user's. So a new tab without the right opener counts only against a `Page.windowOpen` event from
   * `openerId`, one tab per event. A tab the user opens at the same moment has no such event and is left alone.
   */
  watchPopups(openerId: number): PopupWatcher {
    const seen: chrome.tabs.Tab[] = [];
    const shown = new Map<number, number>();
    let openerWindow: number | undefined;
    let focusedWindow: number | undefined;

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
          focusedWindow = w?.id;
        })
        .catch(() => undefined),
    ]).then(() => undefined);

    const windowOpens: Array<{ url: string; used: boolean }> = [];
    let uncreditedDirect = 0;
    const pending: chrome.tabs.Tab[] = [];
    const created = new Set<number>();

    const unknown = (url: string) => !url || url === "about:blank";
    const claimCredit = (tab: chrome.tabs.Tab): boolean => {
      const url = tabUrl(tab);
      const unused = windowOpens.filter((w) => !w.used);
      const credit =
        unused.find((w) => w.url === url) ?? unused.find((w) => unknown(w.url) || unknown(url)); // a tab at another address is someone else's
      if (!credit) return false;
      credit.used = true;
      return true;
    };

    const adopt = (t: chrome.tabs.Tab) => {
      seen.push(t);
      void ready.then(() => {
        const prev = shown.get(t.windowId);
        if (t.active && prev != null && prev !== t.id) {
          void showInstead(prev, t.id!);
        } else if (
          t.windowId !== openerWindow &&
          focusedWindow != null &&
          focusedWindow !== t.windowId
        ) {
          // window.open(…, "popup") made a window of its own, and it took the focus.
          void chrome.windows?.update?.(focusedWindow, { focused: true }).catch(() => undefined);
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
        // Its windowOpen event is used up too, now or when it arrives, so it cannot also claim a tab of the user's.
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

    chrome.tabs.onCreated.addListener(onCreated);
    chrome.tabs.onActivated?.addListener(onActivated);

    const stop = () => {
      chrome.tabs.onCreated.removeListener(onCreated);
      chrome.tabs.onActivated?.removeListener(onActivated);
      stopCdp();
    };

    return {
      ready,
      stop,
      caught: () => seen.length,
      collect: async (settleMs, signal) => {
        try {
          await sleep(settleMs, signal);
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
          const { session } = this.recs.get(openerId) ?? {};
          await this.enter(t.id, { opened: t, session }).catch(() => undefined);
          out.push({ tab: String(t.id), url: redactUrl(tabUrl(t)), title: t.title ?? "" });
        }
        return out;
      },
    };
  }

  // ------------------------------------------------------------------ adoption & serialized grouping
  private ensureRecord(
    tabId: number,
    opened?: chrome.tabs.Tab,
    isSpare?: boolean,
  ): Promise<TabRecord> {
    const existing = this.recs.get(tabId);
    if (existing) {
      if ((opened && !existing.owned) || existing.loose) {
        const wasThere = !!existing.loose && existing.groupId !== undefined;
        existing.owned = true;
        existing.loose = undefined;
        void find(tabId)
          .then(async (tab) => {
            // The user may have put it in a group of their own meanwhile.
            if (tab && !(wasThere && tab.groupId >= 0)) await this.groupOwnedTab(tab);
          })
          .catch(() => void (existing.loose = true));
      }
      return Promise.resolve(existing);
    }
    let inflight = this.entering.get(tabId);
    if (!inflight) {
      inflight = this.createRecord(tabId, opened, isSpare).finally(() =>
        this.entering.delete(tabId),
      );
      this.entering.set(tabId, inflight);
    }
    return inflight;
  }

  /** For one that was just opened there is no wait before the record: what the user does there from now on counts. */
  private async createRecord(
    tabId: number,
    opened?: chrome.tabs.Tab,
    isSpare?: boolean,
  ): Promise<TabRecord> {
    if (!opened && !(await find(tabId))) throw new ToolError("no_tab", `tab ${tabId} was closed`);
    const rec: TabRecord = {
      tabId,
      owned: !!opened,
      state: "active",
      attached: true,
      lastCall: this.now(),
      ...(isSpare ? { spare: true } : {}),
    };
    this.recs.set(tabId, rec);
    if (opened) await this.groupOwnedTab(opened);
    return rec;
  }

  /** One at a time per window: two tabs grouped at once would each find no "Vixi" group and make one. */
  private groupOwnedTab(tab: chrome.tabs.Tab): Promise<void> {
    if (!chrome.tabGroups || !chrome.tabs.group || tab.id == null || tab.pinned) {
      return Promise.resolve();
    }
    const winId = tab.windowId;
    const prev = this.groupingByWindow.get(winId) ?? Promise.resolve();
    const next = prev
      .then(() => this.groupNow(tab.id!))
      .catch(() => undefined)
      .finally(() => {
        if (this.groupingByWindow.get(winId) === next) this.groupingByWindow.delete(winId);
      });
    this.groupingByWindow.set(winId, next);
    return next;
  }

  private async groupNow(tabId: number): Promise<void> {
    try {
      const { id: groupId, isNew } = await afterDrag(async () => {
        const tab = await chrome.tabs.get(tabId);
        const { windowId } = tab;
        const groups = await chrome.tabGroups.query({ windowId, title: GROUP_TITLE });
        // In Zen, groups from other Spaces can appear in tabGroups.query with zero visible tabs in the current Space.
        // Require positive evidence of visible membership before reusing a group.
        let group: chrome.tabGroups.TabGroup | undefined;
        for (const g of groups) {
          const visibleInGroup = await chrome.tabs
            .query({ windowId, groupId: g.id })
            .catch(() => []);
          if (visibleInGroup.length > 0) {
            group = g;
            break;
          }
        }
        if (!group) {
          const id = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
          return { id, isNew: true };
        }
        if (tab.groupId !== group.id)
          await chrome.tabs.group({ tabIds: [tabId], groupId: group.id });
        return { id: group.id, isNew: false };
      });
      const rec = this.recs.get(tabId);
      if (rec) rec.groupId = groupId;
      void this.save();
      if (isNew) {
        await afterDrag(() =>
          chrome.tabGroups.update(groupId, {
            title: GROUP_TITLE,
            color: GROUP_COLOR,
            collapsed: false,
          }),
        );
      }
    } catch (e) {
      // Else popup and app windows, which cannot hold tab groups, or the tab was closed.
      const rec = this.recs.get(tabId);
      if (rec && isTabsLocked(e)) rec.loose = true;
    }
  }

  async focusTab(tabId: number): Promise<void> {
    try {
      const t = await chrome.tabs.get(tabId);
      if (!t.active) await afterDrag(() => chrome.tabs.update(tabId, { active: true }));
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
    await this.sendOverlay(tabId, this.msgFor(rec), { inject: true });
  }

  /**
   * While trusted input is dispatched, a click under the bar must reach the page, so the bar lets it through. With `areas`
   * (where the input will go), only when they touch the bar: Stop keeps working during a long drawing elsewhere on the page,
   * and while Vixi types (no areas at all).
   */
  async lock(tabId: number, locked: boolean, areas?: Area[]): Promise<void> {
    if (areas && !areas.length) return;
    await this.load();
    if (locked && !this.recs.get(tabId)?.attached) return;
    await this.sendOverlay(tabId, {
      type: "vixi:overlay",
      op: "interactive",
      interactive: !locked,
      ...(locked && areas ? { areas } : {}),
    });
  }

  /** For the live preview: what the agent is doing in the tab, for `ms` or until something else is said or done there. */
  say(tabId: number, session: string | undefined, words: string, ms = STATUS_MAX_MS): void {
    this.said.set(tabId, { words, session, until: this.now() + ms });
  }

  /** It has done what it said, and nothing else has been said since. */
  hasDone(tabId: number, session: string | undefined): void {
    const words = this.doing(tabId, session);
    if (words) this.say(tabId, session, words, LABEL_MS);
  }

  /** What that agent is doing in the tab, or has just done. */
  doing(tabId: number, session?: string): string | undefined {
    const said = this.said.get(tabId);
    if (!said || said.session !== session || this.now() >= said.until) return undefined;
    return said.words;
  }

  /** Shows the agent's cursor; resolves with how long its glide takes (0: nothing to wait for). */
  async cursor(
    tabId: number,
    session: string | undefined,
    m: Omit<OverlayMsg, "type" | "op">,
  ): Promise<number> {
    if (this.stateOf(tabId) !== "active") return 0;
    if (m.labelKey)
      this.say(tabId, session, cursorWords(m.labelKey, m.labelArg), GLIDE_MS + LABEL_MS);
    const from = this.cursorAt.get(tabId);
    if (m.x != null && m.y != null) this.cursorAt.set(tabId, { x: m.x, y: m.y });
    const r = (await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "cursor", ...m, ...(from && !m.live ? { from } : {}) },
      { inject: true },
    )) as { ms?: unknown } | undefined;
    return typeof r?.ms === "number" && r.ms > 0 ? r.ms : 0;
  }

  /** Says in the bar what the agent is doing when that points nowhere on the page; without `labelKey` that is over. */
  async status(
    tabId: number,
    session: string | undefined,
    labelKey?: OverlayMsg["labelKey"],
  ): Promise<void> {
    if (this.stateOf(tabId) !== "active") return;
    if (labelKey) this.say(tabId, session, cursorWords(labelKey));
    else this.hasDone(tabId, session);
    await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "status", ...(labelKey ? { labelKey } : {}) },
      { inject: !!labelKey },
    );
  }

  async handoff(tabId: number, open: boolean, message?: string): Promise<void> {
    this.changeHands(tabId);
    this.changed();
    await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "handoff", open, ...(message ? { message } : {}) },
      { inject: open },
    );
  }

  isBare(tabId: number): boolean {
    return this.now() < (this.bareUntil.get(tabId) ?? 0);
  }

  async hide(tabId: number, hidden: boolean): Promise<void> {
    if (!hidden) this.bareUntil.set(tabId, this.now() + FADE_IN_MS);
    if (!this.recs.get(tabId)?.attached) return;
    if (hidden) this.bareUntil.set(tabId, Infinity);
    await this.sendOverlay(tabId, { type: "vixi:overlay", op: hidden ? "hide" : "show" });
  }

  /**
   * Has the bar and the cursor make way for a screenshot, until `hide(tabId, false)`. The red edge stays on the screen:
   * the answer says where it is, to take it out of the picture. Null if the picture has to be taken without it (`hide`).
   */
  async still(tabId: number, watched: boolean): Promise<Edge | null> {
    if (!this.recs.get(tabId)?.attached) return null;
    this.bareUntil.set(tabId, Infinity);
    const r = (await this.sendOverlay(tabId, { type: "vixi:overlay", op: "still", watched })) as
      { edge?: Edge | null } | undefined;
    return r?.edge ?? null;
  }

  /** A page that is busy or shows a JavaScript dialog does not answer: never hold a tool call for it. */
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

  /** `inject`: load the overlay first if the page does not have it yet (a new document). It fetches the tab's state itself. */
  private async sendOverlay(
    tabId: number,
    msg: OverlayMsg,
    o: { inject?: boolean } = {},
  ): Promise<unknown> {
    try {
      return await this.bounded(chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }));
    } catch (e) {
      if (!o.inject || /did not answer/.test((e as Error)?.message ?? "")) return undefined;
      try {
        await this.bounded(
          chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            world: "ISOLATED",
            files: [OVERLAY_FILE],
            injectImmediately: true, // the default waits for the page to finish loading
          }),
          1500,
        );
        return await this.bounded(chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }));
      } catch {
        return undefined; // a page extensions may not touch; the tab group still marks it
      }
    }
  }
}
