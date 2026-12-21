// Vixi's session in the user's own Chrome: which tabs Vixi is driving right now, and everything the user sees about it.
//
//   - Every tab a tool call touches is ADOPTED: it joins the Chrome tab group titled "Vixi" (red, the brand star) and
//     gets the in-page indicator (page/overlay.ts: outline + pill with the Vixi symbol, "Vixi is using this tab",
//     Take over, Stop). The debugger stays attached so console / network history exists when asked for.
//   - Control is SHARED, not locked: the overlay is click-through, the user can type and scroll in the same tab, and
//     the page agent reports trusted user input so the next tool result says "the user changed the page".
//   - Take over pauses Vixi on that tab (calls return user_took_over); Stop aborts running calls and blocks the tab for
//     a couple of minutes (user_stopped); both end with the pill's "Hand back" / "Let Vixi continue".
//   - After 90 s without a call the tab is RELEASED: overlay removed, and a tab that was the user's own goes back to
//     the group and position it had. Tabs Vixi opened stay in the "Vixi" group.
import { ToolError } from "./hnp";
import type { KV } from "./store";
import type { CdpManager } from "./tools/cdp";
import type { OverlayMsg, OverlayState } from "../page/overlay";

export const GROUP_TITLE = "Vixi";
export const GROUP_COLOR = "red" as const;
export const IDLE_MS = 15_000;
export const RELEASE_MS = 90_000;
export const STOP_MS = 120_000;
export const TAKEOVER_MS = 15 * 60_000;
export const OVERLAY_FILE = "page/overlay.js";
const KEY = "vixiSession";
const SCRIPT_ID = "vixi-overlay";

export type VState = OverlayState;

export interface Rec {
  tabId: number;
  state: VState;
  /** Vixi created this tab (it stays in the group after release). */
  opened: boolean;
  prevGroup: number;
  prevIndex: number;
  prevWindow: number;
  lastCall: number;
  since: number;
  /** stopped / takeover expire at this time (ms). */
  until?: number;
  note?: { key: "dialog"; arg?: string };
  calls: number;
}

interface Linked {
  tabId: number;
  ac: AbortController;
}

export class VixiSession {
  private recs = new Map<number, Rec>();
  private timers = new Map<
    number,
    { idle?: ReturnType<typeof setTimeout>; release?: ReturnType<typeof setTimeout> }
  >();
  private linked = new Set<Linked>();
  private adopting = new Map<number, Promise<Rec>>();
  private grouping: Promise<void> = Promise.resolve();
  private registered = false;
  private loaded: Promise<void> | null = null;

  constructor(
    private kv: KV,
    private cdp: CdpManager,
    private now: () => number = Date.now,
  ) {}

  /** Restore the session after a service worker restart (state lives in chrome.storage.session). */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const saved = (await this.kv.get<Rec[]>(KEY)) ?? [];
      for (const r of saved) {
        try {
          await chrome.tabs.get(r.tabId);
        } catch {
          continue; // closed meanwhile
        }
        this.recs.set(r.tabId, r);
        this.cdp.pin(r.tabId);
        this.schedule(r);
      }
      // Tabs closed while the worker was asleep: forget them now (their onRemoved finds nothing to delete).
      if (this.recs.size < saved.length) await this.persist();
      if (this.recs.size) await this.registerScript();
      else if (saved.length) await this.unregisterScript();
    })();
    return this.loaded;
  }

  private async persist() {
    await this.kv.set(KEY, [...this.recs.values()]).catch(() => undefined);
  }

  get(tabId: number): Rec | undefined {
    return this.recs.get(tabId);
  }

  all(): Rec[] {
    return [...this.recs.values()];
  }

  /** State for browser.tabs. */
  stateOf(tabId: number): VState | null {
    return this.recs.get(tabId)?.state ?? null;
  }

  // ------------------------------------------------------------------ entering and leaving a call
  /**
   * Called at the start of every tool call that targets a tab. Adopts the tab on first use; throws user_stopped /
   * user_took_over while the user has the tab. `focus`: bring the tab to the front when it is adopted (acting tools).
   */
  async enter(
    tabId: number,
    tool: string,
    opts: { focus?: boolean; opened?: boolean } = {},
  ): Promise<{ adopted: boolean }> {
    await this.load();
    let rec = this.recs.get(tabId);
    if (rec) {
      if (rec.state === "stopped") {
        if (rec.until && this.now() < rec.until)
          throw new ToolError(
            "user_stopped",
            "The user pressed Stop on this tab. Stop working here and tell them; do not retry unless they ask you to continue.",
          );
        rec.state = "active";
        rec.until = undefined;
      } else if (rec.state === "takeover") {
        throw new ToolError(
          "user_took_over",
          "The user took over this tab and is using it. Do not act on it; tell them you are waiting and that they can press 'Hand back to Vixi' when done, or ask them what to do next.",
        );
      }
    }
    let adopted = false;
    if (!rec) {
      rec = await this.adopt(tabId, !!opts.opened);
      adopted = true;
    }
    if (this.cdp.userCancelled(tabId) && rec.state !== "stopped") {
      await this.stop(tabId, "debugging bar cancelled");
      throw new ToolError(
        "user_stopped",
        "The user cancelled Vixi's access to this tab (Chrome's debugging bar). Stop working here and tell them.",
      );
    }
    rec.lastCall = this.now();
    rec.calls++;
    const wasIdle = rec.state === "idle";
    rec.state = "active";
    this.schedule(rec);
    if (adopted && opts.focus) await this.focusTab(tabId);
    if (adopted || wasIdle) await this.pushOverlay(tabId);
    void this.cdp.ensure(tabId);
    if (adopted) await this.persist();
    return { adopted };
  }

  leave(tabId: number) {
    const rec = this.recs.get(tabId);
    if (!rec) return;
    rec.lastCall = this.now();
    this.schedule(rec);
  }

  /** Aborts when the user stops or takes over this tab while the call runs. */
  link(tabId: number | null, signal: AbortSignal): { signal: AbortSignal; done: () => void } {
    const ac = new AbortController();
    const onAbort = () => ac.abort(signal.reason);
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    const l: Linked = { tabId: tabId ?? -1, ac };
    this.linked.add(l);
    return {
      signal: ac.signal,
      done: () => {
        this.linked.delete(l);
        signal.removeEventListener("abort", onAbort);
      },
    };
  }

  private abortCalls(tabId: number, err: ToolError) {
    for (const l of this.linked) if (l.tabId === tabId) l.ac.abort(err);
  }

  /** A call on the tab is still running (a long draw, wait or handoff): it neither goes idle nor is released meanwhile. */
  private busy(tabId: number): boolean {
    for (const l of this.linked) if (l.tabId === tabId) return true;
    return false;
  }

  private schedule(rec: Rec) {
    const t = this.timers.get(rec.tabId) ?? {};
    if (t.idle) clearTimeout(t.idle);
    if (t.release) clearTimeout(t.release);
    t.idle = undefined;
    t.release = undefined;
    const sinceCall = this.now() - rec.lastCall;
    if (rec.state === "active")
      t.idle = setTimeout(
        () => void (this.busy(rec.tabId) || this.setState(rec.tabId, "idle")),
        Math.max(0, IDLE_MS - sinceCall),
      );
    const limit =
      rec.state === "stopped" ? STOP_MS : rec.state === "takeover" ? TAKEOVER_MS : RELEASE_MS;
    t.release = setTimeout(
      () => void (this.busy(rec.tabId) || this.release(rec.tabId, "idle")),
      Math.max(0, limit - sinceCall),
    );
    this.timers.set(rec.tabId, t);
  }

  private async setState(tabId: number, state: VState) {
    const rec = this.recs.get(tabId);
    if (!rec || rec.state === state) return;
    if (state === "idle" && rec.state !== "active") return;
    rec.state = state;
    await this.pushOverlay(tabId);
    await this.persist();
  }

  // ------------------------------------------------------------------ the user's controls (pill buttons)
  async stop(tabId: number, why = "user"): Promise<void> {
    await this.load();
    let rec = this.recs.get(tabId);
    if (!rec) rec = await this.adopt(tabId, false);
    rec.state = "stopped";
    rec.until = this.now() + STOP_MS;
    rec.lastCall = this.now();
    this.schedule(rec);
    this.abortCalls(
      tabId,
      new ToolError(
        "user_stopped",
        `The user pressed Stop on this tab (${why}). Stop working here and tell them; do not retry unless they ask you to continue.`,
      ),
    );
    // Stop means stop: Chrome's debugging bar goes now, not when the stop expires.
    this.cdp.unpin(tabId);
    await this.cdp.detach(tabId);
    await this.pushOverlay(tabId);
    await this.persist();
  }

  async takeover(tabId: number): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    if (!rec) return;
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
    if (!rec) return;
    this.cdp.clearCancelled(tabId);
    this.cdp.pin(tabId);
    rec.state = "active";
    rec.until = undefined;
    rec.lastCall = this.now();
    this.schedule(rec);
    await this.pushOverlay(tabId);
    await this.persist();
  }

  /** Called by the minute watchdog: the service worker may have slept through the timers. */
  async sweep(): Promise<void> {
    await this.load();
    await this.cdp.sweep();
    const t = this.now();
    for (const rec of [...this.recs.values()]) {
      if (this.busy(rec.tabId)) continue;
      const limit =
        rec.state === "stopped" ? STOP_MS : rec.state === "takeover" ? TAKEOVER_MS : RELEASE_MS;
      if (t - rec.lastCall >= limit) await this.release(rec.tabId, "idle");
      else if (rec.state === "active" && t - rec.lastCall >= IDLE_MS)
        await this.setState(rec.tabId, "idle");
    }
  }

  /** Vixi is paused or disconnected: let go of every tab. */
  async releaseAll(reason: string): Promise<void> {
    await this.load();
    for (const rec of [...this.recs.values()]) await this.release(rec.tabId, reason);
    await this.cdp.detachAll();
  }

  async dismiss(tabId: number): Promise<void> {
    await this.release(tabId, "dismissed");
  }

  /** The user (or a timeout) ends Vixi's use of the tab. */
  async release(tabId: number, reason = "done"): Promise<void> {
    await this.load();
    const rec = this.recs.get(tabId);
    const t = this.timers.get(tabId);
    if (t?.idle) clearTimeout(t.idle);
    if (t?.release) clearTimeout(t.release);
    this.timers.delete(tabId);
    if (!rec) return;
    this.recs.delete(tabId);
    // Only a tab Vixi opened that went quiet keeps the debugger (and Chrome's bar) for a while; Stop, Dismiss, Pause and
    // Disconnect let go at once.
    const linger = rec.opened && reason === "idle" && rec.state !== "stopped";
    this.cdp.unpin(tabId, linger);
    if (!linger) await this.cdp.detach(tabId);
    await this.sendOverlay(tabId, { type: "vixi:overlay", op: "remove" }, false);
    if (!rec.opened) await this.restoreGroup(rec);
    if (!this.recs.size) await this.unregisterScript();
    await this.persist();
  }

  async onTabRemoved(tabId: number) {
    await this.load();
    const t = this.timers.get(tabId);
    if (t?.idle) clearTimeout(t.idle);
    if (t?.release) clearTimeout(t.release);
    this.timers.delete(tabId);
    if (this.recs.delete(tabId)) {
      if (!this.recs.size) await this.unregisterScript();
      await this.persist();
    }
  }

  /** A page navigated in a Vixi tab: show the indicator again (the registered script usually beats this by a long way). */
  async onTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) {
    await this.load();
    if (!this.recs.has(tabId)) return;
    if (changeInfo.status === "complete") await this.pushOverlay(tabId);
  }

  setNote(tabId: number, note: Rec["note"]) {
    const rec = this.recs.get(tabId);
    if (!rec) return;
    rec.note = note;
    void this.pushOverlay(tabId);
  }

  /** What a freshly loaded page in a Vixi tab should show (reply to the overlay's vixi:hello). */
  hello(tabId: number): OverlayMsg | null {
    const rec = this.recs.get(tabId);
    return rec ? this.msgFor(rec) : null;
  }

  // ------------------------------------------------------------------ adoption, grouping
  /** Parallel calls on a tab Vixi does not have yet adopt it once. */
  private adopt(tabId: number, opened: boolean): Promise<Rec> {
    let p = this.adopting.get(tabId);
    if (!p) {
      p = this.adoptNow(tabId, opened).finally(() => this.adopting.delete(tabId));
      this.adopting.set(tabId, p);
    }
    return p;
  }

  private async adoptNow(tabId: number, opened: boolean): Promise<Rec> {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new ToolError("no_tab", `no tab ${tabId}`);
    }
    const rec: Rec = {
      tabId,
      state: "active",
      opened,
      prevGroup: tab.groupId ?? -1,
      prevIndex: tab.index,
      prevWindow: tab.windowId,
      lastCall: this.now(),
      since: this.now(),
      calls: 0,
    };
    this.recs.set(tabId, rec);
    this.cdp.pin(tabId);
    await this.registerScript();
    await this.groupTab(tab);
    return rec;
  }

  /** One at a time: two tabs adopted at once would each find no "Vixi" group and make one. */
  private groupTab(tab: chrome.tabs.Tab): Promise<void> {
    this.grouping = this.grouping.then(() => this.groupNow(tab));
    return this.grouping;
  }

  private async groupNow(tab: chrome.tabs.Tab) {
    if (!chrome.tabGroups || !chrome.tabs.group || tab.id == null || tab.pinned) return;
    try {
      const existing = await chrome.tabGroups.query({ windowId: tab.windowId, title: GROUP_TITLE });
      const gid = existing[0]?.id;
      if (gid != null && tab.groupId === gid) return;
      const groupId =
        gid != null
          ? await chrome.tabs.group({ tabIds: [tab.id], groupId: gid })
          : await chrome.tabs.group({
              tabIds: [tab.id],
              createProperties: { windowId: tab.windowId },
            });
      if (gid == null)
        await chrome.tabGroups.update(groupId, {
          title: GROUP_TITLE,
          color: GROUP_COLOR,
          collapsed: false,
        });
    } catch {
      /* e.g. a popup or app window cannot hold groups */
    }
  }

  /** A tab that was the user's own goes back to the group (or no group) and the place it had. */
  private async restoreGroup(rec: Rec) {
    if (!chrome.tabGroups || !chrome.tabs.ungroup) return;
    try {
      const tab = await chrome.tabs.get(rec.tabId);
      const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: GROUP_TITLE });
      if (tab.groupId == null || tab.groupId < 0 || !groups.some((g) => g.id === tab.groupId))
        return; // the user moved it themselves
      if (rec.prevGroup >= 0 && rec.prevWindow === tab.windowId) {
        try {
          await chrome.tabs.group({ tabIds: [rec.tabId], groupId: rec.prevGroup });
        } catch {
          await chrome.tabs.ungroup(rec.tabId);
        }
      } else await chrome.tabs.ungroup(rec.tabId);
      if (rec.prevWindow === tab.windowId)
        await chrome.tabs.move(rec.tabId, { index: rec.prevIndex }).catch(() => undefined);
    } catch {
      /* tab closed */
    }
  }

  async focusTab(tabId: number) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (!t.active) await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(t.windowId, { focused: true }).catch(() => undefined);
    } catch {
      /* gone */
    }
  }

  // ------------------------------------------------------------------ the in-page indicator
  private msgFor(rec: Rec): OverlayMsg {
    return {
      type: "vixi:overlay",
      op: "set",
      state: rec.state,
      ...(rec.note ? { noteKey: rec.note.key, noteArg: rec.note.arg } : {}),
    };
  }

  async pushOverlay(tabId: number) {
    const rec = this.recs.get(tabId);
    if (!rec) return;
    await this.sendOverlay(tabId, this.msgFor(rec), true);
  }

  /** Switch the pill's buttons off while trusted input is dispatched (a click under the pill must reach the page). */
  async lock(tabId: number, locked: boolean) {
    await this.load(); // a dialog can outlast the worker: the unlock may be the first event after a restart
    if (locked && !this.recs.has(tabId)) return;
    await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "interactive", interactive: !locked },
      false,
    );
  }

  /**
   * Show the AI cursor (page/overlay.ts op "cursor"). Resolves with how long the glide takes (0: no overlay answered, or it is
   * not Vixi's turn on the tab), so the caller can time the real input after it.
   */
  async cursor(tabId: number, m: Omit<OverlayMsg, "type" | "op">): Promise<number> {
    const rec = this.recs.get(tabId);
    if (!rec || rec.state !== "active") return 0;
    const r = (await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "cursor", ...m },
      false,
    )) as { ms?: unknown } | undefined;
    return typeof r?.ms === "number" && r.ms > 0 ? r.ms : 0;
  }

  /** browser.handoff's "Your turn" banner (overlay op "handoff"). */
  async handoff(tabId: number, open: boolean, message?: string) {
    await this.sendOverlay(
      tabId,
      { type: "vixi:overlay", op: "handoff", open, ...(message ? { message } : {}) },
      open,
    );
  }

  /** Hide the indicator for a screenshot. */
  async hide(tabId: number, hidden: boolean) {
    if (!this.recs.has(tabId)) return;
    await this.sendOverlay(tabId, { type: "vixi:overlay", op: hidden ? "hide" : "show" }, false);
  }

  /** A page that is blocked (a JavaScript dialog is open) never answers: never wait for the indicator longer than this. */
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
        /* restricted page (chrome://, web store), or blocked: the tab group still shows it */
      }
      return undefined;
    }
  }

  private async registerScript() {
    if (this.registered || !chrome.scripting?.registerContentScripts) return;
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] }).catch(() => undefined);
      await chrome.scripting.registerContentScripts([
        {
          id: SCRIPT_ID,
          matches: ["<all_urls>"],
          js: [OVERLAY_FILE],
          runAt: "document_start",
          allFrames: false,
          persistAcrossSessions: false,
          world: "ISOLATED",
        },
      ]);
      this.registered = true;
    } catch {
      /* the onUpdated path still re-injects after load */
    }
  }

  // Not gated on `registered`: the registration outlives a service worker restart, which resets the flag.
  private async unregisterScript() {
    this.registered = false;
    if (!chrome.scripting?.unregisterContentScripts) return;
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] }).catch(() => undefined);
  }
}
