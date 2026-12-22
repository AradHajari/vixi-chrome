// chrome.debugger (CDP 1.3) session manager, attached lazily per tab.
//
// Debugger-only capabilities are isolated here: when DevTools or another extension holds the tab, or
// when Chrome's debugging infobar detaches CDP (`canceled_by_user`), we enter a short re-attach cooldown
// and let callers fall back cleanly to `chrome.scripting` rather than aborting unrelated work or fighting
// Chrome's infobar in a loop. Explicit user Stop / Take over live solely in Workspace.
//
// Tabs in an active Workspace session stay pinned so console/network logs and focus emulation survive
// between calls. Vixi-owned tabs linger up to WORK_IDLE_MS after going quiet so Chrome's browser-wide
// debugging bar stays steady while the model thinks, then detaches once all work stops.
import { ENABLE_COMMANDS, TabLog } from "./logs";

export class CdpUnavailable extends Error {}
/** A JavaScript dialog (alert / confirm / prompt / beforeunload) blocks the page: commands would hang. */
export class CdpDialogOpen extends Error {
  constructor(public dialog: { type: string; message: string }) {
    super(`a ${dialog.type} dialog is open: ${dialog.message}`);
  }
}

export const IDLE_DETACH_MS = 30_000;
export const WORK_IDLE_MS = 2 * 60_000;
export const DETACH_COOLDOWN_MS = 60_000;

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
  private blocked = new Map<number, number>(); // tabId -> re-attach cooldown until (ms)
  private pinned = new Set<number>();
  private lingering = new Set<number>();
  private lastUse = 0;
  /** Logs outlive a debugger detach so the model can still inspect console/network after idle detach. */
  private logs = new Map<number, TabLog>();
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
      // Chrome's DetachReason only reports "target_closed" or "canceled_by_user" (which covers infobar dismissal,
      // DevTools replacement, and internal target detaches). Cool down re-attach so we never fight Chrome's infobar,
      // while non-CDP fallbacks continue uninterrupted.
      if (reason === "canceled_by_user") {
        this.blocked.set(source.tabId, this.now() + DETACH_COOLDOWN_MS);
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

  /** Clears a re-attach cooldown (e.g. when the user explicitly hands a tab back to Vixi). */
  clearBlock(tabId: number): void {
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

  pin(tabId: number): void {
    this.pinned.add(tabId);
    this.lingering.delete(tabId);
    const s = this.sessions.get(tabId);
    if (s?.timer) {
      clearTimeout(s.timer);
      s.timer = null;
    }
  }

  /** `linger`: a Vixi-owned tab kept attached until global work goes quiet (WORK_IDLE_MS). */
  unpin(tabId: number, linger = false): void {
    if (!this.pinned.delete(tabId)) return;
    if (linger) this.lingering.add(tabId);
    this.touch(tabId);
  }

  isPinned(tabId: number): boolean {
    return this.pinned.has(tabId);
  }

  /** Attach now and enable DevTools domains (including focus emulation for background tabs). */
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
        // Chrome keeps this extension's debugger attached across an MV3 service-worker restart:
        // only the owning extension can send commands to it.
        const ours =
          /already attached/i.test(msg) &&
          (await api.sendCommand({ tabId }, "Page.enable").then(
            () => true,
            () => false,
          ));
        if (ours) return this.enable(tabId, entry);
        this.sessions.delete(tabId);
        if (/already attached/i.test(msg)) {
          this.blocked.set(tabId, this.now() + DETACH_COOLDOWN_MS);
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

  private async enable(tabId: number, entry: Entry): Promise<void> {
    entry.log.attachedAt = this.now();
    for (const [method, params] of ENABLE_COMMANDS) {
      try {
        await this.api!.sendCommand({ tabId }, method, params);
      } catch {
        /* a domain the target lacks (e.g. an error page): carry on */
      }
    }
  }

  private touch(tabId: number): void {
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
      /* already detached */
    }
  }

  forget(tabId: number): void {
    const s = this.sessions.get(tabId);
    if (s?.timer) clearTimeout(s.timer);
    this.sessions.delete(tabId);
    this.blocked.delete(tabId);
    this.pinned.delete(tabId);
    this.lingering.delete(tabId);
    this.logs.delete(tabId);
  }

  async detachAll(): Promise<void> {
    this.lingering.clear();
    await Promise.all([...this.sessions.keys()].map((id) => this.detach(id)));
    await this.sweep();
  }

  /** Detaches debuggers left orphaned by an MV3 service-worker restart (never touches DevTools or pinned tabs). */
  async sweep(): Promise<void> {
    const targets = await this.api?.getTargets?.().catch(() => []);
    for (const t of targets ?? []) {
      if (!t.attached || t.tabId == null || this.sessions.has(t.tabId) || this.pinned.has(t.tabId))
        continue;
      await this.api!.detach({ tabId: t.tabId }).catch(() => undefined);
    }
  }
}
