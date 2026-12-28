// chrome.debugger (CDP 1.3) sessions, attached to a tab when a call first needs them.
//
// The debugger can be unavailable: another extension has the tab, or the user dismissed Chrome's debugging bar. Vixi then
// leaves it alone for DETACH_COOLDOWN_MS, and the tools that can do without it use chrome.scripting (common.ts, withCdpAction).
//
// A tab in use is PINNED: the debugger stays, so the console and network history and focus emulation last between calls. A
// tab Vixi opened then LINGERS until Vixi has made no call in any tab for WORK_IDLE_MS. Chrome shows its "started debugging
// this browser" bar in every window while any debugger is attached, and each time it comes or goes every page is resized,
// so it should come once and go once, not between calls while the model thinks.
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
/** The longest a picture holds up the next one, and one for which Chrome draws the page at another scale. */
export const PICTURE_MS = 2000;
export const SCALED_PICTURE_MS = 10_000;

type DebuggerApi = typeof chrome.debugger;

/** Commands that still work (or are needed) while a dialog is open. */
const DIALOG_SAFE =
  /^(Page\.(handleJavaScriptDialog|enable|disable|getNavigationHistory|navigateToHistoryEntry|stopLoading|reload)|Runtime\.(enable|disable)|Network\.(enable|disable)|Log\.(enable|disable)|Target\.|Browser\.)/;

interface Entry {
  id: number;
  timer: ReturnType<typeof setTimeout> | null;
  attaching?: Promise<void>;
  log: TabLog;
  /** The keys and mouse buttons that are down, each with the event that lets go of it. */
  held: Map<string, [method: string, params: Record<string, unknown>]>;
  /** Ends when the next picture may be taken. */
  picture?: Promise<void>;
}

const DEBUGGER_DETACH_RE =
  /Detached while handling command|Debugger is not attached|Target closed|Cannot access a chrome:/i;

export class CdpManager {
  private sessions = new Map<number, Entry>();
  private nextSessionId = 1;
  private lockedSession = new Map<number, { id: number; count: number }>();
  private blocked = new Map<number, number>(); // tabId -> re-attach cooldown until (ms)
  private pinned = new Set<number>();
  /** Tabs it was let go of. What a call that was cut short still does must not bring it back; the next call (`pin`) may. */
  private ended = new Set<number>();
  private lingering = new Set<number>();
  private lastUse = 0;
  /** Logs outlive a debugger detach so the model can still inspect console/network after idle detach. */
  private logs = new Map<number, TabLog>();
  private listeners = new Set<
    (tabId: number, method: string, params: Record<string, unknown>) => void
  >();
  private detachListeners = new Set<(tabId: number, reason: string) => void>();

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
      // The user pressed Cancel or the × on Chrome's debugging bar. Chrome reports both the same way, and the × is mostly
      // pressed to be rid of the bar, so this pauses the debugger and not the agent: Stop, in the tab's own bar, does that.
      if (reason === "canceled_by_user") {
        this.blocked.set(source.tabId, this.now() + DETACH_COOLDOWN_MS);
      }
      this.notifyDetach(source.tabId, reason);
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

  onDetach(fn: (tabId: number, reason: string) => void): () => void {
    this.detachListeners.add(fn);
    return () => this.detachListeners.delete(fn);
  }

  sessionOf(tabId: number): number | null {
    return this.sessions.get(tabId)?.id ?? null;
  }

  private notifyDetach(tabId: number, reason: string): void {
    for (const f of [...this.detachListeners]) f(tabId, reason);
  }

  /** Prevents mid-action silent re-attach if the debugger session drops between commands. */
  lockSession(tabId: number, sessionId: number): () => void {
    const cur = this.lockedSession.get(tabId);
    if (cur && cur.id === sessionId) cur.count += 1;
    else this.lockedSession.set(tabId, { id: sessionId, count: 1 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.lockedSession.get(tabId);
      if (!entry || entry.id !== sessionId) return;
      entry.count -= 1;
      if (entry.count <= 0) this.lockedSession.delete(tabId);
    };
  }

  get supported(): boolean {
    return !!this.api;
  }

  /** The user gave the tab back to Vixi: no need to wait out the pause. */
  clearBlock(tabId: number): void {
    this.blocked.delete(tabId);
  }

  /** Milliseconds until the debugger may be attached to the tab again. */
  blockedFor(tabId: number): number {
    return Math.max(0, (this.blocked.get(tabId) ?? 0) - this.now());
  }

  usable(tabId: number): boolean {
    return !!this.api && this.blockedFor(tabId) === 0;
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
    this.ended.delete(tabId);
    this.lingering.delete(tabId);
    const s = this.sessions.get(tabId);
    if (s?.timer) {
      clearTimeout(s.timer);
      s.timer = null;
    }
  }

  /** `linger`: a tab Vixi opened, kept attached until Vixi's work goes quiet (see the top of this file). */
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
    if (!this.usable(tabId) || this.ended.has(tabId)) return false;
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
    const locked = this.lockedSession.get(tabId);
    const existing = this.sessions.get(tabId);
    if (locked != null && existing?.id !== locked.id) {
      throw new CdpUnavailable("debugger session ended mid-action");
    }
    if (existing) {
      if (existing.attaching) await existing.attaching;
      return;
    }
    const entry: Entry = {
      id: this.nextSessionId++,
      timer: null,
      log: this.log(tabId),
      held: new Map(),
    };
    this.sessions.set(tabId, entry);
    entry.attaching = (async () => {
      try {
        await api.attach({ tabId }, "1.3");
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        // The debugger outlives a restart of the service worker. Only its owner's commands go through, so this tells
        // Vixi's own session from someone else's.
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
    const refuse = () => {
      if (!this.usable(tabId) || this.ended.has(tabId))
        throw new CdpUnavailable("debugger unavailable for this tab");
      const locked = this.lockedSession.get(tabId);
      if (locked != null && this.sessions.get(tabId)?.id !== locked.id)
        throw new CdpUnavailable("debugger session ended mid-action");
    };
    refuse();
    this.lastUse = this.now();
    await this.attach(tabId);
    refuse(); // it may have been let go of meanwhile
    const sentSession = this.sessions.get(tabId);
    this.touch(tabId);
    const log = this.log(tabId);
    if (log.dialog && !DIALOG_SAFE.test(method)) throw new CdpDialogOpen(log.dialog);
    this.keepHeld(tabId, method, params);
    try {
      const cmd = this.command<T>(tabId, method, params).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e ?? "");
        if (this.sessions.get(tabId) !== sentSession || DEBUGGER_DETACH_RE.test(msg)) {
          if (this.sessions.get(tabId) === sentSession) {
            if (sentSession?.timer) clearTimeout(sentSession.timer);
            this.sessions.delete(tabId);
            this.lingering.delete(tabId);
            for (const f of [...this.detachListeners]) f(tabId, "command_detached");
          }
          throw new CdpUnavailable(msg || "debugger detached while handling command");
        }
        throw e;
      });
      if (DIALOG_SAFE.test(method)) return await cmd;
      let stop: () => void = () => undefined;
      const dialog = new Promise<never>((_, reject) => {
        stop = log.watchDialog(() => {
          if (!log.dialog) return;
          this.sessions.get(tabId)?.held.clear(); // as for a user: the dialog gets the release, and the page never does
          reject(new CdpDialogOpen(log.dialog));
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

  /** For the live preview: sends to the session that is there. It attaches nothing, and is no use of the tab. */
  async peek<T>(tabId: number, method: string, params: Record<string, unknown>): Promise<T> {
    const session = this.sessions.get(tabId);
    await session?.attaching;
    const isThere = () => !!session && this.sessions.get(tabId) === session;
    if (!isThere() || !this.usable(tabId) || this.log(tabId).dialog)
      throw new CdpUnavailable("nothing to look with");
    const result = await this.command<T>(tabId, method, params);
    if (!isThere()) throw new CdpUnavailable("debugger session ended");
    return result;
  }

  /**
   * One picture of a tab at a time. For the whole page Chrome draws it at another scale, and then goes back to the one it
   * found. A picture begun meanwhile finds that other scale, and leaves the tab in it: half its size on a Retina screen.
   * Chrome never answers some of those that it was asked for just as the page was replaced: the next one goes on without.
   */
  private async command<T>(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    const send = () => this.api!.sendCommand({ tabId }, method, params) as Promise<T>;
    const session = this.sessions.get(tabId);
    if (method !== "Page.captureScreenshot" || !session) return send();
    const before = session.picture;
    let done = () => undefined as void;
    session.picture = new Promise((resolve) => (done = resolve));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (before) await before;
      if (this.sessions.get(tabId) !== session) throw new CdpUnavailable("debugger session ended");
      timer = setTimeout(done, params.clip ? SCALED_PICTURE_MS : PICTURE_MS);
      return await send();
    } finally {
      clearTimeout(timer);
      done();
    }
  }

  /** Notes what an input event leaves pressed. */
  private keepHeld(tabId: number, method: string, params: Record<string, unknown>): void {
    const held = this.sessions.get(tabId)?.held;
    const { type, x, y, button, code } = params;
    if (!held) return;
    if (type === "mousePressed")
      held.set("mouse", [method, { type: "mouseReleased", x, y, button, clickCount: 1 }]);
    else if (type === "mouseMoved") Object.assign(held.get("mouse")?.[1] ?? {}, { x, y });
    else if (type === "mouseReleased") held.delete("mouse");
    else if (type === "keyDown" || type === "rawKeyDown")
      held.set(String(code), [method, { ...params, type: "keyUp" }]);
    else if (type === "keyUp") held.delete(String(code));
  }

  async detach(tabId: number): Promise<void> {
    this.ended.add(tabId);
    const s = this.sessions.get(tabId);
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    this.sessions.delete(tabId);
    this.lingering.delete(tabId);
    this.notifyDetach(tabId, "detached");
    if (s.attaching) {
      await s.attaching.catch(() => undefined); // nothing to detach before that
      if (this.sessions.has(tabId)) return; // a new call wants it again
    }
    // A button left down would turn the user's next move into a drag. An open dialog would keep the answer waiting.
    for (const [method, params] of s.log.dialog ? [] : s.held.values())
      await this.api?.sendCommand({ tabId }, method, params).catch(() => undefined);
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
    this.lockedSession.delete(tabId);
    this.blocked.delete(tabId);
    this.pinned.delete(tabId);
    this.lingering.delete(tabId);
    this.ended.delete(tabId);
    this.logs.delete(tabId);
    if (s) this.notifyDetach(tabId, "target_closed");
  }

  async detachAll(): Promise<void> {
    this.lingering.clear();
    await Promise.all([...this.sessions.keys()].map((id) => this.detach(id)));
    await this.sweep();
  }

  /**
   * Lets go of debuggers a restarted service worker lost track of, or Chrome's bar would stay up for good. Detaching can only
   * end Vixi's own sessions. A pinned tab is in use: its next call takes the debugger back.
   */
  async sweep(): Promise<void> {
    const targets = await this.api?.getTargets?.().catch(() => []);
    for (const t of targets ?? []) {
      if (!t.attached || t.tabId == null || this.sessions.has(t.tabId) || this.pinned.has(t.tabId))
        continue;
      await this.api!.detach({ tabId: t.tabId }).catch(() => undefined);
    }
  }
}
