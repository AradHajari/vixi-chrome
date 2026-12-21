// chrome.debugger (CDP 1.3) sessions, attached lazily per tab.
// Debugger-only features are isolated here: when chrome.debugger is missing (Safari, Firefox) or another
// debugger holds the tab (DevTools, another extension), callers fall back to chrome.scripting + synthetic events.
//
// A tab that is in Vixi's session is PINNED: the debugger stays attached (so console / network history and
// emulation survive between calls), and detaches when the session releases the tab. A tab Vixi opened then LINGERS
// until Vixi has made no call at all for WORK_IDLE_MS: Chrome shows its "started debugging this browser" bar on every
// tab while any debugger is attached, and each time it comes or goes every tab is resized (heavy pages like Word
// redraw, which flashes). So the bar comes once when the agent starts and goes once when it is done, not between
// calls while the model thinks. Other tabs (the user's own) detach after 30 s idle.
import { ENABLE_COMMANDS, TabLog } from "./logs";

export class CdpUnavailable extends Error {}
/** A JavaScript dialog (alert / confirm / prompt / beforeunload) blocks the page: commands would hang. */
export class CdpDialogOpen extends Error {
  constructor(public dialog: { type: string; message: string }) {
    super(`a ${dialog.type} dialog is open: ${dialog.message}`);
  }
}

export const IDLE_DETACH_MS = 30_000;
export const WORK_IDLE_MS = 10 * 60_000;

type DebuggerApi = typeof chrome.debugger;

/** Commands that still work (or are needed) while a dialog is open. */
const DIALOG_SAFE =
  /^(Page\.(handleJavaScriptDialog|enable|disable|getNavigationHistory|navigateToHistoryEntry|stopLoading|reload)|Runtime\.(enable|disable)|Network\.(enable|disable)|Log\.(enable|disable)|Target\.|Browser\.)/;

interface Entry {
  timer: ReturnType<typeof setTimeout> | null;
  attaching?: Promise<void>;
  log: TabLog;
}

export class CdpManager {
  private sessions = new Map<number, Entry>();
  private blocked = new Map<number, number>(); // tabId -> blocked until (ms)
  private cancelled = new Map<number, number>(); // tabId -> the user cancelled Chrome's debugging bar until (ms)
  private pinned = new Set<number>();
  private lingering = new Set<number>();
  private lastUse = 0;
  /** Logs outlive a debugger detach for a while (the model asks for them after the idle detach). */
  private logs = new Map<number, TabLog>();
  /** Called when the user cancels Chrome's debugging bar on a tab. */
  onUserCancel: ((tabId: number) => void) | null = null;
  /** Extra CDP event listeners (drag interception, ...). */
  private listeners = new Set<
    (tabId: number, method: string, params: Record<string, unknown>) => void
  >();

  constructor(
    private api: DebuggerApi | undefined,
    private idleMs = IDLE_DETACH_MS,
    private now: () => number = Date.now,
    private workIdleMs = WORK_IDLE_MS,
  ) {
    api?.onDetach.addListener((source, reason) => {
      if (source.tabId == null) return;
      const s = this.sessions.get(source.tabId);
      if (s?.timer) clearTimeout(s.timer);
      this.sessions.delete(source.tabId);
      this.lingering.delete(source.tabId);
      // The user clicked "Cancel" on Chrome's debugging bar: respect it for a while.
      if (reason === "canceled_by_user") {
        this.blocked.set(source.tabId, this.now() + 5 * 60_000);
        this.cancelled.set(source.tabId, this.now() + 5 * 60_000);
        this.onUserCancel?.(source.tabId);
      }
    });
    api?.onEvent?.addListener((source, method, params) => {
      if (source.tabId == null) return;
      const log = this.logs.get(source.tabId);
      const p = (params ?? {}) as Record<string, unknown>;
      log?.onEvent(method, p);
      for (const f of [...this.listeners]) f(source.tabId, method, p);
    });
  }

  listen(fn: (tabId: number, method: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get supported(): boolean {
    return !!this.api;
  }

  /** The user pressed Cancel on Chrome's "started debugging this browser" bar: that is a "stop", not "use the weaker path". */
  userCancelled(tabId: number): boolean {
    const until = this.cancelled.get(tabId);
    return !!until && until > this.now();
  }

  /** Lets Vixi act on the tab again after a Cancel (the user pressed "Let Vixi continue"). */
  clearCancelled(tabId: number) {
    this.cancelled.delete(tabId);
    this.blocked.delete(tabId);
  }

  usable(tabId: number): boolean {
    if (!this.api) return false;
    const until = this.blocked.get(tabId);
    if (until && until > this.now()) return false;
    return true;
  }

  isAttached(tabId: number): boolean {
    return this.sessions.has(tabId);
  }

  /** The tab's log buffers (created on first use, kept across idle detaches). */
  log(tabId: number): TabLog {
    let l = this.logs.get(tabId);
    if (!l) {
      l = new TabLog(this.now);
      this.logs.set(tabId, l);
    }
    return l;
  }

  hasLog(tabId: number): boolean {
    return this.logs.has(tabId);
  }

  pin(tabId: number) {
    this.pinned.add(tabId);
    this.lingering.delete(tabId);
    const s = this.sessions.get(tabId);
    if (s?.timer) {
      clearTimeout(s.timer);
      s.timer = null;
    }
  }

  /** `linger`: a tab Vixi opened, kept attached until Vixi's work goes quiet (see the top of this file). */
  unpin(tabId: number, linger = false) {
    if (!this.pinned.delete(tabId)) return;
    if (linger) this.lingering.add(tabId);
    this.touch(tabId);
  }

  isPinned(tabId: number): boolean {
    return this.pinned.has(tabId);
  }

  /** Attach now (and enable the DevTools domains) so the tab's console / network history starts filling. */
  async ensure(tabId: number): Promise<boolean> {
    if (!this.usable(tabId)) return false;
    this.lastUse = this.now();
    try {
      await this.attach(tabId);
      this.touch(tabId);
      return true;
    } catch (e) {
      if (e instanceof CdpUnavailable) return false;
      throw e;
    }
  }

  private async attach(tabId: number): Promise<void> {
    const api = this.api;
    if (!api) throw new CdpUnavailable("chrome.debugger is not available");
    const existing = this.sessions.get(tabId);
    if (existing) {
      if (existing.attaching) await existing.attaching;
      return;
    }
    const entry: Entry = { timer: null, log: this.log(tabId) };
    this.sessions.set(tabId, entry);
    entry.attaching = (async () => {
      try {
        await api.attach({ tabId }, "1.3");
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        // Chrome keeps Vixi's debugger attached across a service worker restart: only the owner's commands go through.
        const ours =
          /already attached/i.test(msg) &&
          (await api.sendCommand({ tabId }, "Page.enable").then(
            () => true,
            () => false,
          ));
        if (ours) return this.enable(tabId, entry);
        this.sessions.delete(tabId);
        if (/already attached/i.test(msg)) {
          // Another debugger (DevTools, another extension) owns this tab: use the fallbacks for a minute.
          this.blocked.set(tabId, this.now() + 60_000);
          throw new CdpUnavailable(`another debugger is attached to this tab (${msg})`);
        }
        throw new CdpUnavailable(msg);
      }
      await this.enable(tabId, entry);
    })();
    try {
      await entry.attaching;
    } finally {
      entry.attaching = undefined;
    }
  }

  private async enable(tabId: number, entry: Entry) {
    entry.log.attachedAt = this.now();
    // Runtime.enable replays console messages and exceptions the page logged before we attached.
    for (const [method, params] of ENABLE_COMMANDS) {
      try {
        await this.api!.sendCommand({ tabId }, method, params);
      } catch {
        /* a domain the target lacks (e.g. a chrome-error page): carry on */
      }
    }
  }

  private touch(tabId: number) {
    const s = this.sessions.get(tabId);
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    if (this.pinned.has(tabId)) return;
    if (!this.lingering.has(tabId)) {
      s.timer = setTimeout(() => void this.detach(tabId), this.idleMs);
      return;
    }
    const quietFor = this.now() - this.lastUse;
    if (quietFor >= this.workIdleMs) return void this.detach(tabId);
    s.timer = setTimeout(() => this.touch(tabId), this.workIdleMs - quietFor);
  }

  async send<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (!this.usable(tabId)) throw new CdpUnavailable("debugger unavailable for this tab");
    this.lastUse = this.now();
    await this.attach(tabId);
    this.touch(tabId);
    const log = this.log(tabId);
    if (log.dialog && !DIALOG_SAFE.test(method)) throw new CdpDialogOpen(log.dialog);
    try {
      // Race the command against a dialog opening: a blocking alert() freezes the renderer and the command never answers.
      const cmd = this.api!.sendCommand({ tabId }, method, params) as Promise<T>;
      if (DIALOG_SAFE.test(method)) return await cmd;
      let stop: () => void = () => undefined;
      const dialog = new Promise<never>((_, reject) => {
        stop = log.watchDialog(() => {
          if (log.dialog) reject(new CdpDialogOpen(log.dialog));
        });
      });
      try {
        return await Promise.race([cmd, dialog]);
      } finally {
        stop();
      }
    } finally {
      this.touch(tabId);
    }
  }

  async detach(tabId: number): Promise<void> {
    const s = this.sessions.get(tabId);
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    this.sessions.delete(tabId);
    this.lingering.delete(tabId);
    try {
      await this.api?.detach({ tabId });
    } catch {
      /* already gone */
    }
  }

  forget(tabId: number) {
    const s = this.sessions.get(tabId);
    if (s?.timer) clearTimeout(s.timer);
    this.sessions.delete(tabId);
    this.blocked.delete(tabId);
    this.cancelled.delete(tabId);
    this.pinned.delete(tabId);
    this.lingering.delete(tabId);
    this.logs.delete(tabId);
  }

  async detachAll(): Promise<void> {
    this.lingering.clear();
    await Promise.all([...this.sessions.keys()].map((id) => this.detach(id)));
    await this.sweep(); // and any this worker lost track of when it restarted
  }

  /**
   * The minute watchdog: a debugger this worker no longer tracks (it restarted and lost its timers) is let go, so Chrome's
   * bar cannot stay up for good. A tab Vixi opened that was lingering when the worker restarted goes now, not after WORK_IDLE_MS. Detaching only ever ends Vixi's own session (DevTools or another extension are untouched).
   */
  async sweep(): Promise<void> {
    const targets = await this.api?.getTargets?.().catch(() => []);
    for (const t of targets ?? []) {
      // A pinned tab is still in Vixi's session (restored after a restart): its next call takes the debugger back.
      if (!t.attached || t.tabId == null || this.sessions.has(t.tabId) || this.pinned.has(t.tabId))
        continue;
      await this.api!.detach({ tabId: t.tabId }).catch(() => undefined);
    }
  }
}
