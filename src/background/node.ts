// The browser node: settings, pairing with a Vixi server (one-time code → long-lived token), the WebSocket with
// reconnect/backoff, revocation, pause, and the status the popup shows. Chrome specifics are injected (see index.ts) so this
// runs under tests with fakes.
import {
  type Settings,
  DEFAULT_SETTINGS,
  PAIR_PATH,
  defaultDeviceName,
  normalizeOrigin,
  validateOffer,
  wsUrl,
} from "./config";
import {
  CLOSE_BAD_SERVER,
  Connection,
  type ServerKey,
  type WsCtor,
  isServerKey,
  sameKey,
} from "./connection";
import { type Activity, Dispatcher, type ToolFn } from "./dispatcher";
import type { KV } from "./store";
import { type PairOffer, type Status, OFFER_KEY, SETTINGS_KEY, STATUS_KEY } from "../shared/types";

const PAIRED = "paired";
/** Server close codes that mean the token is no longer valid (the device was unpaired on the server). */
export const CLOSE_REVOKED = new Set([4401, 4403]);
/** The server dropped this socket for a newer one from the same device: never fight it with reconnects. */
export const CLOSE_REPLACED = 4409;
/** Pairing codes are short-lived; an offer older than this is dropped instead of failing on Connect. */
export const OFFER_TTL_MS = 10 * 60_000;
/** A socket that has not opened by now is stuck (a dead network never answers the TCP handshake): drop it and retry. */
export const CONNECT_TIMEOUT_MS = 15_000;

export interface Paired {
  server: string;
  deviceId: string;
  token: string;
  /** The server's identity, pinned at pairing. */
  serverKey: ServerKey;
}

export type Badge = "online" | "busy" | "paused" | "off" | "reconnecting";

export interface NodeDeps {
  local: KV;
  session: KV;
  tools: Record<string, ToolFn>;
  fetch: typeof fetch;
  WebSocket: WsCtor;
  setBadge: (b: Badge) => void;
  broadcast?: (s: Status) => void;
  tabTitle?: (tab: unknown) => Promise<string | null>;
  /** Sends the current tab list (`tabs.update`); called on every (re)registration. */
  onRegistered?: () => void;
  version: string;
  userAgent: string;
  browser: string | (() => string);
  defaultLabel?: () => string;
  now?: () => number;
  heartbeatMs?: number;
  random?: () => number;
  /** First reconnect pause (doubles up to MAX_BACKOFF_MS); 1 s by default. */
  minBackoffMs?: number;
  connectTimeoutMs?: number;
  probeMs?: number;
}

/** An agent that starts waits 20 s for the browser (mcp/server.ts): the next attempt has to come within that. */
const MAX_BACKOFF_MS = 15_000;

/** Paused comes before the connection's state: pausing lets go of the agent's tabs, connected or not (index.ts, setBadge). */
function badgeOf(s: Status): Badge {
  if (s.phase === "unpaired" || s.phase === "revoked") return "off";
  if (s.paused) return "paused";
  if (s.phase !== "online") return "reconnecting";
  return s.activity ? "busy" : "online";
}

export class BrowserNode {
  status: Status = {
    phase: "unpaired",
    paused: false,
    deviceId: null,
    deviceName: "",
    server: "",
    registered: false,
    offer: null,
    activity: null,
    error: null,
    connectedSince: null,
    reason: null,
    lastTest: null,
  };
  conn: Connection | null = null;
  readonly dispatcher: Dispatcher;
  paired: Paired | null = null;
  private settingsCache: Settings = { ...DEFAULT_SETTINGS };
  private connecting: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs: number;
  private nextAttemptAt = 0;
  private lastNudge = 0;
  /** Closed with 4409: stay off until the user reconnects or pairs again (another socket now holds this device). */
  private replaced = false;
  private activities = new Map<string, { tool: string; tabTitle: string | null }>();
  private now: () => number;

  /** A call is running. */
  get isBusy(): boolean {
    return this.dispatcher.isBusy;
  }

  /** The user has connected this browser to Vixi, and has not paused it. */
  get isOn(): boolean {
    return !!this.paired && !this.settingsCache.paused;
  }

  constructor(private d: NodeDeps) {
    this.now = d.now ?? Date.now;
    this.backoffMs = d.minBackoffMs ?? 1000;
    this.dispatcher = new Dispatcher({
      tools: d.tools,
      isPaused: () => this.settingsCache.paused,
      onActivity: (a) => void this.onActivity(a),
      onEnter: (call_id, tab, step) => this.notify("tool.enter", { call_id, tab, step }),
      maxTimeoutS: 960, // browser.handoff waits up to 15 minutes for the user
    });
  }

  private browserKind(): string {
    return typeof this.d.browser === "function" ? this.d.browser() : this.d.browser;
  }

  // ------------------------------------------------------------------ settings / status
  async settings(): Promise<Settings> {
    const s = {
      ...DEFAULT_SETTINGS,
      ...((await this.d.local.get<Partial<Settings>>(SETTINGS_KEY)) ?? {}),
    };
    if (!s.deviceName.trim())
      s.deviceName = this.d.defaultLabel
        ? this.d.defaultLabel()
        : defaultDeviceName(this.d.userAgent);
    this.settingsCache = s;
    return s;
  }

  /** `node.register` params (docs/PROTOCOL.md). */
  registerParams(): Record<string, unknown> {
    return {
      deviceId: this.paired?.deviceId ?? null,
      label: this.settingsCache.deviceName,
      browser: this.browserKind(),
      extensionVersion: this.d.version,
      tools: Object.keys(this.d.tools).sort(),
    };
  }

  private async setStatus(patch: Partial<Status>) {
    if (patch.error === null && !("reason" in patch)) patch = { ...patch, reason: null };
    this.status = {
      ...this.status,
      ...patch,
      paused: this.settingsCache.paused,
      deviceName: this.settingsCache.deviceName,
    };
    const s = this.status;
    // Pairing keeps the badge it had: a re-pair from a working connection must not release the agent's tabs.
    if (s.phase !== "pairing") this.d.setBadge(badgeOf(s));
    await this.d.session.set(STATUS_KEY, s).catch(() => undefined);
    this.d.broadcast?.(s);
  }

  async getStatus(): Promise<Status> {
    return this.status;
  }

  // ------------------------------------------------------------------ lifecycle
  async init(): Promise<void> {
    await this.settings();
    const stored = await this.d.local.get<Paired>(PAIRED);
    // A stored pairing without a valid server key cannot prove who it talks to: it must be made again.
    const invalid = !!stored && !isServerKey(stored.serverKey);
    if (invalid) await this.d.local.remove(PAIRED);
    this.paired =
      invalid || !stored
        ? null
        : { ...stored, server: normalizeOrigin(stored.server) ?? stored.server };
    const offer = await this.storedOffer();
    const last = await this.d.session.get<Status>(STATUS_KEY).catch(() => undefined);
    if (this.paired) {
      await this.setStatus({
        phase: "connecting",
        deviceId: this.paired.deviceId,
        server: this.paired.server,
        offer,
        error: null,
      });
      void this.ensureConnected();
    } else {
      await this.setStatus({
        phase: last?.phase === "revoked" ? "revoked" : "unpaired",
        server: last?.server ?? "",
        offer,
        error: invalid
          ? "The saved pairing is not valid. Pair this browser again to keep using Vixi."
          : (last?.error ?? null),
      });
    }
  }

  /** Called by the chrome.alarms watchdog (and on worker start-up). */
  async watchdog(): Promise<void> {
    await this.settings();
    if (this.paired && !this.replaced && !this.conn?.isOpen && this.now() >= this.nextAttemptAt) {
      this.nextAttemptAt = 0;
      void this.ensureConnected();
    }
  }

  // ------------------------------------------------------------------ pairing
  /** Exchanges a one-time pairing code (from chrome_connect) for this browser's token. */
  async pair(rawServer: string, rawCode: string): Promise<Status> {
    const server = normalizeOrigin(rawServer);
    const code = rawCode.replace(/\s+/g, "").toUpperCase();
    if (!server)
      return this.pairFailed("", "Enter the server address, like http://127.0.0.1:19989.");
    if (!code) return this.pairFailed(server, "Enter the pairing code your agent gave you.");
    const s = await this.settings();
    await this.setStatus({ phase: "pairing", server, error: null });
    let r: Response;
    try {
      r = await this.d.fetch(`${server}${PAIR_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          code,
          label: s.deviceName,
          browser: this.browserKind(),
          extensionVersion: this.d.version,
        }),
      });
    } catch {
      return this.pairFailed(
        server,
        `Can't reach ${new URL(server).host}. Check the address and that Vixi is running.`,
        "network",
      );
    }
    if (!r.ok) {
      const msg = [400, 401, 403, 404, 410].includes(r.status)
        ? "That code is wrong or expired. Ask your agent to connect Chrome again for a new one."
        : `Vixi answered HTTP ${r.status}.`;
      return this.pairFailed(server, msg, r.status >= 500 ? "server" : null);
    }
    const j = (await r.json().catch(() => ({}))) as {
      deviceId?: unknown;
      token?: unknown;
      serverKey?: unknown;
    };
    if (
      typeof j.deviceId !== "string" ||
      typeof j.token !== "string" ||
      !j.token ||
      !isServerKey(j.serverKey)
    )
      return this.pairFailed(server, "Vixi sent an unexpected answer.", "server");
    if (this.paired?.server === server && !sameKey(this.paired.serverKey, j.serverKey))
      return this.pairFailed(
        server,
        "The program at this address is not the one this browser is paired with (its key is different). If you reinstalled Vixi, press Disconnect and pair again.",
      );
    // The old pairing (if any) is only dropped once the new one is in hand: a failed re-pair keeps it.
    if (this.paired) await this.forget();
    this.paired = {
      server,
      deviceId: j.deviceId,
      token: j.token,
      serverKey: j.serverKey,
    };
    this.replaced = false;
    await this.d.local.set(PAIRED, this.paired);
    await this.clearOffer();
    await this.setStatus({
      phase: "connecting",
      deviceId: j.deviceId,
      server,
      offer: null,
      error: null,
    });
    this.backoffMs = this.d.minBackoffMs ?? 1000;
    this.nextAttemptAt = 0;
    void this.ensureConnected();
    return this.status;
  }

  private async pairFailed(
    server: string,
    error: string,
    reason: Status["reason"] = null,
  ): Promise<Status> {
    // A failed re-pair leaves the pairing that still works (and its connection) as it was.
    const phase = !this.paired
      ? "unpaired"
      : this.conn?.isOpen
        ? "online"
        : this.conn
          ? "connecting"
          : "offline";
    await this.setStatus({ phase, server: this.paired?.server ?? server, error, reason });
    return this.status;
  }

  /** A page offered one-click pairing. Never pairs by itself: stored until the user confirms it. */
  async offer(
    raw: { code?: unknown; server?: unknown },
    pageOrigin: string,
  ): Promise<PairOffer | null> {
    const valid = validateOffer(raw, pageOrigin);
    if (!valid) return null;
    const offer: PairOffer = { ...valid, expiresAt: this.now() + OFFER_TTL_MS };
    if (this.paired?.server === offer.server && this.conn?.isOpen) return null; // already connected there
    // A page cannot pull a paired browser over to another server: switching is done by hand in the popup.
    if (this.paired && this.paired.server !== offer.server) return null;
    await this.d.session.set(OFFER_KEY, offer);
    await this.setStatus({ offer });
    return offer;
  }

  async acceptOffer(): Promise<Status> {
    const offer = await this.storedOffer();
    if (!offer) {
      await this.setStatus({
        offer: null,
        error: "That pairing link expired. Ask your agent to connect Chrome again for a new one.",
      });
      return this.status;
    }
    return this.pair(offer.server, offer.code);
  }

  async dismissOffer(): Promise<Status> {
    await this.clearOffer();
    await this.setStatus({ offer: null });
    return this.status;
  }

  private async storedOffer(): Promise<PairOffer | null> {
    const offer =
      this.status.offer ??
      (await this.d.session.get<PairOffer>(OFFER_KEY).catch(() => undefined)) ??
      null;
    if (offer && offer.expiresAt != null && this.now() > offer.expiresAt) {
      await this.clearOffer();
      return null;
    }
    return offer;
  }

  private async clearOffer() {
    await this.d.session.remove(OFFER_KEY).catch(() => undefined);
  }

  // ------------------------------------------------------------------ connection
  ensureConnected(): Promise<void> {
    if (this.connecting) return this.connecting;
    const p: Promise<void> = this.connect().finally(() => {
      if (this.connecting === p) this.connecting = null;
    });
    this.connecting = p;
    return p;
  }

  private async connect(): Promise<void> {
    if (this.conn) return;
    const paired = this.paired;
    if (!paired) {
      await this.setStatus({ phase: this.status.phase === "revoked" ? "revoked" : "unpaired" });
      return;
    }
    await this.settings();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.status.phase !== "online")
      await this.setStatus({ phase: "connecting", error: null, reason: null });
    // Disconnected or re-paired while awaiting: never open a socket with a token that is no longer ours.
    if (this.paired !== paired || this.conn) return this.conn ? undefined : this.connect();
    const conn = new Connection(
      wsUrl(paired.server),
      { token: paired.token, serverKey: paired.serverKey },
      this.dispatcher,
      () => this.registerParams(),
      {
        onOpen: () =>
          void this.setStatus({
            phase: "online",
            error: null,
            reason: null,
            connectedSince: this.now(),
            deviceId: paired.deviceId,
          }),
        onRegistered: () => {
          void this.setStatus({ registered: true });
          this.d.onRegistered?.();
        },
        onRegisterFailed: () => void this.setStatus({ registered: false }),
        onServerRejected: () =>
          void this.setStatus({
            error: `Something else is answering at ${new URL(paired.server).host} and could not prove it is the server you paired with. Nothing was sent to it.`,
            reason: "server",
          }),
      },
      this.d.WebSocket,
      this.d.heartbeatMs,
    );
    this.conn = conn;
    void conn.closed.then((info) => this.onClosed(conn, info));
    const stuck = setTimeout(() => {
      if (!conn.isOpen) conn.abandon(1006, "connect timeout");
    }, this.d.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    try {
      await conn.opened;
    } catch {
      return; // onClosed handles it
    } finally {
      clearTimeout(stuck);
    }
  }

  private async onClosed(
    conn: Connection,
    info: { code: number; reason: string; opened: boolean },
  ) {
    if (this.conn !== conn) return;
    this.conn = null;
    // A server that never proved the pinned identity cannot unpair us by closing with a "revoked" code.
    if (CLOSE_REVOKED.has(info.code) && conn.verified) return this.onRevoked();
    if (!this.paired) return; // disconnected on purpose
    this.dispatcher.cancelRunning("the connection to Vixi dropped");
    if (info.code === CLOSE_REPLACED) {
      this.replaced = true;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      await this.setStatus({
        phase: "offline",
        registered: false,
        connectedSince: null,
        reason: null,
        error:
          "This browser connected to Vixi again from somewhere else. Press Reconnect to use it here.",
      });
      return;
    }
    if (info.opened && this.now() - conn.openedAt > 60_000)
      this.backoffMs = this.d.minBackoffMs ?? 1000;
    // An impostor on the port: keep the warning onServerRejected set, rather than "offline" with no reason.
    const impostor = info.code === CLOSE_BAD_SERVER;
    await this.setStatus({
      phase: "offline",
      registered: false,
      connectedSince: null,
      reason: impostor ? "server" : info.opened ? null : "network",
      error: impostor ? this.status.error : info.opened ? null : "Cannot reach Vixi; retrying",
    });
    this.scheduleRetry();
  }

  private scheduleRetry() {
    const rnd = this.d.random ?? Math.random;
    const delay = this.backoffMs * (0.8 + 0.4 * rnd());
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.nextAttemptAt = this.now() + delay;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.ensureConnected();
    }, delay);
  }

  private async onRevoked() {
    const server = this.paired?.server ?? this.status.server;
    await this.forget();
    await this.setStatus({
      phase: "revoked",
      server,
      deviceId: null,
      registered: false,
      connectedSince: null,
      reason: null,
      error: "This browser was unpaired on the server. Connect it again with a new code.",
    });
  }

  private async forget() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await this.d.local.remove(PAIRED);
    this.paired = null;
    const c = this.conn;
    this.conn = null;
    c?.close(1000, "forget");
    this.dispatcher.cancelRunning("this browser was disconnected from Vixi");
  }

  /** Revokes this browser on the server when it is reachable (the token stops working there too), then forgets it here. */
  async disconnect(): Promise<Status> {
    const server = this.paired?.server ?? this.status.server;
    if (this.conn?.isOpen) await this.conn.request("node.unpair", {}, 3000).catch(() => undefined);
    await this.forget();
    await this.settings();
    await this.setStatus({
      phase: "unpaired",
      server,
      deviceId: null,
      registered: false,
      connectedSince: null,
      error: null,
      activity: null,
    });
    return this.status;
  }

  async setPaused(paused: boolean): Promise<Status> {
    const raw = (await this.d.local.get<Partial<Settings>>(SETTINGS_KEY)) ?? {};
    await this.d.local.set(SETTINGS_KEY, { ...raw, paused });
    await this.settings();
    if (paused) this.dispatcher.cancelRunning("the user paused Vixi in this browser");
    await this.setStatus({});
    return this.status;
  }

  async settingsChanged(): Promise<Status> {
    const prevName = this.settingsCache.deviceName;
    const s = await this.settings();
    await this.setStatus({});
    if (prevName !== s.deviceName && this.conn?.isOpen) void this.conn.register();
    return this.status;
  }

  /** Wake-up fast path (throttled to once per 3 s): reconnect now if there is no socket, probe the one there is. */
  async nudge(): Promise<void> {
    const now = this.now();
    if (now - this.lastNudge < 3000) return;
    this.lastNudge = now;
    if (!this.paired || this.replaced) return;
    if (this.conn?.isOpen) void this.conn.probe(this.d.probeMs);
    else if (!this.conn) {
      this.backoffMs = this.d.minBackoffMs ?? 1000;
      this.nextAttemptAt = 0;
      void this.ensureConnected();
    }
  }

  async testConnection(): Promise<Status> {
    let ok = false;
    if (this.conn?.isOpen) ok = await this.conn.probe(this.d.probeMs);
    else if (this.paired) {
      await this.reconnect();
      ok = !!this.conn?.isOpen;
    }
    await this.setStatus({ lastTest: { ok, at: this.now() } });
    return this.status;
  }

  async reconnect(): Promise<Status> {
    this.replaced = false;
    this.backoffMs = this.d.minBackoffMs ?? 1000;
    this.nextAttemptAt = 0;
    const stuck = this.conn;
    if (stuck && !stuck.isOpen) {
      this.conn = null;
      this.connecting = null;
      stuck.close(1000, "retry");
    }
    await this.ensureConnected();
    return this.status;
  }

  /** Extension → server notification (e.g. `tabs.update`); dropped when not connected. */
  notify(method: string, params: unknown) {
    if (this.conn?.isOpen) this.conn.notify(method, params);
  }

  // ------------------------------------------------------------------ activity
  private async onActivity(a: Activity) {
    if (a.phase === "start") {
      this.activities.set(a.callId, { tool: a.tool, tabTitle: null });
      if (a.args.tab != null && this.d.tabTitle) {
        void this.d
          .tabTitle(a.args.tab)
          .catch(() => null)
          .then(async (title) => {
            const cur = this.activities.get(a.callId);
            if (!cur || !title) return;
            this.activities.set(a.callId, { ...cur, tabTitle: title });
            await this.setStatus({ activity: [...this.activities.values()].pop() ?? null });
          });
      }
    } else this.activities.delete(a.callId);
    await this.setStatus({ activity: [...this.activities.values()].pop() ?? null });
  }
}
