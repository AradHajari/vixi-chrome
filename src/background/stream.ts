// On-demand live view of a tab: CDP Page.startScreencast frames sent as `stream.frame` notifications, with flow control
// (at most MAX_IN_FLIGHT unacked frames; newer frames replace a waiting one, nothing queues), an fps cap, quality that
// adapts to backpressure, and a screenshot poll for tabs whose compositor stops producing frames (background / occluded).
// Nothing runs while no stream is active: no CDP listener, no timers.
//
// Streams are not tool calls, so the overlay's "Take over" (which refuses agent tools on the tab) does not pause them:
// the person watching keeps seeing what the user does.
import { MAX_FRAME_BYTES, tooBig } from "./connection";
import { ToolError } from "./hnp";
import { jpegSizeB64 } from "./tools/jpeg";

export const MAX_IN_FLIGHT = 2;
export const FALLBACK_AFTER_MS = 1500;
export const POLL_INTERVAL_MS = 500; // <= 2 fps
export const MIN_QUALITY = 30;
const RESTART_GAP_MS = 1000;
const FAST_ACK_MS = 150;
const FAST_ACKS_TO_RAISE = 10;
const MIN_WIDTH = 320;

export type EndReason = "tab_closed" | "detached" | "stopped" | "socket_closed";
export interface Viewport {
  width: number;
  height: number;
  dpr: number;
}

type Listener = (tabId: number, method: string, params: Record<string, unknown>) => void;

export interface StreamDeps {
  cdp: {
    send<T = Record<string, unknown>>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<T>;
    listen(fn: Listener): () => void;
  };
  notify: (method: string, params: unknown) => void;
  /** The tab to stream (args.tab, else the agent's current tab, never the user's); throws ToolError when it may not be streamed. */
  resolveTab: (tab: unknown) => Promise<number>;
  /** Fallback still (base64 jpeg) for a tab without screencast frames. */
  screenshot: (tabId: number, maxWidth: number, quality: number) => Promise<string>;
  cursorOf?: (tabId: number) => { x: number; y: number } | undefined;
  isPaused?: () => boolean;
  now?: () => number;
}

interface Frame {
  data: string;
  viewport?: Viewport;
}

interface Stream {
  id: string;
  tabId: number;
  maxWidth: number;
  quality: number;
  baseQuality: number;
  minIntervalMs: number;
  viewport: Viewport;
  seq: number;
  acked: number;
  sentAt: Map<number, number>;
  pending: Frame | null;
  lastEmit: number;
  emitTimer: ReturnType<typeof setTimeout> | null;
  watchdog: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  polling: boolean;
  lastRestart: number;
  fastAcks: number;
}

const clampNum = (v: unknown, def: number, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;

export class StreamManager {
  readonly streams = new Map<string, Stream>();
  private unlisten: (() => void) | null = null;
  private ids = 0;
  /** Bumped by stopAll: a start still awaiting CDP when everything stopped (socket closed, pause) must not survive it. */
  private epoch = 0;
  private now: () => number;

  constructor(private d: StreamDeps) {
    this.now = d.now ?? Date.now;
  }

  /** JSON-RPC handlers for hnp's Dispatcher (`methods`). */
  methods(): Record<string, (p: Record<string, unknown>) => Promise<unknown>> {
    return {
      "stream.start": (p) => this.start(p),
      "stream.stop": async (p) => {
        if (typeof p.streamId === "string") await this.stop(p.streamId, "stopped");
        else await this.stopAll("stopped");
        return { stopped: true };
      },
      "stream.ack": async (p) => {
        if (typeof p.streamId === "string" && typeof p.seq === "number")
          this.ack(p.streamId, p.seq);
        return { ok: true };
      },
    };
  }

  async start(p: Record<string, unknown>) {
    if (this.d.isPaused?.()) throw new ToolError("paused", "Vixi is paused in this browser");
    const epoch = this.epoch;
    const tabId = await this.d.resolveTab(p.tab);
    const viewport = await this.measure(tabId);
    if (epoch !== this.epoch)
      throw new ToolError("stopped", "the stream was stopped while starting");
    // After the awaits, so two starts racing on one tab still leave a single stream.
    for (const s of [...this.streams.values()])
      if (s.tabId === tabId) await this.stop(s.id, "stopped");
    const quality = Math.round(clampNum(p.quality, 60, MIN_QUALITY, 100));
    const s: Stream = {
      id: `s${++this.ids}-${tabId}`,
      tabId,
      viewport,
      quality,
      baseQuality: quality,
      maxWidth: Math.round(clampNum(p.maxWidth, 1280, MIN_WIDTH, 3840)),
      minIntervalMs: 1000 / clampNum(p.maxFps, 24, 1, 30),
      seq: 0,
      acked: 0,
      sentAt: new Map(),
      pending: null,
      lastEmit: -Infinity,
      emitTimer: null,
      watchdog: null,
      pollTimer: null,
      polling: false,
      lastRestart: -Infinity,
      fastAcks: 0,
    };
    this.unlisten ??= this.d.cdp.listen((tab, method, params) => this.onEvent(tab, method, params));
    this.streams.set(s.id, s);
    try {
      await this.screencast(s);
    } catch (e) {
      if (this.streams.get(s.id) === s) await this.stop(s.id, "socket_closed");
      throw e;
    }
    if (this.streams.get(s.id) !== s)
      throw new ToolError("stopped", "the stream was stopped while starting");
    this.armWatchdog(s);
    return { streamId: s.id, tabId, viewport };
  }

  async stop(streamId: string, reason: EndReason): Promise<void> {
    const s = this.streams.get(streamId);
    if (!s) return;
    this.streams.delete(streamId);
    for (const t of [s.emitTimer, s.watchdog, s.pollTimer]) if (t) clearTimeout(t);
    s.emitTimer = s.watchdog = s.pollTimer = null;
    s.pending = null;
    this.idle();
    if (reason !== "tab_closed" && reason !== "detached")
      await this.d.cdp.send(s.tabId, "Page.stopScreencast").catch(() => undefined);
    if (reason !== "socket_closed") this.d.notify("stream.ended", { streamId, reason });
  }

  async stopAll(reason: EndReason): Promise<void> {
    this.epoch++;
    await Promise.all([...this.streams.keys()].map((id) => this.stop(id, reason)));
  }

  onTabGone(tabId: number, reason: "tab_closed" | "detached" | "stopped") {
    for (const s of [...this.streams.values()]) if (s.tabId === tabId) void this.stop(s.id, reason);
  }

  ack(streamId: string, seq: number) {
    const s = this.streams.get(streamId);
    if (!s || seq <= s.acked) return;
    const sent = s.sentAt.get(seq);
    for (const k of s.sentAt.keys()) if (k <= seq) s.sentAt.delete(k);
    s.acked = Math.min(seq, s.seq);
    if (sent != null && this.now() - sent < FAST_ACK_MS && s.quality < s.baseQuality) {
      if (++s.fastAcks >= FAST_ACKS_TO_RAISE) {
        s.fastAcks = 0;
        s.quality = Math.min(s.baseQuality, s.quality + 5);
        void this.restart(s);
      }
    } else if (sent != null && this.now() - sent >= FAST_ACK_MS) s.fastAcks = 0;
    this.pump(s);
  }

  // ------------------------------------------------------------------ internals
  private idle() {
    if (this.streams.size || !this.unlisten) return;
    this.unlisten();
    this.unlisten = null;
  }

  private async measure(tabId: number): Promise<Viewport> {
    const m = await this.d.cdp.send<{
      cssVisualViewport?: { clientWidth: number; clientHeight: number };
      visualViewport?: { clientWidth: number };
    }>(tabId, "Page.getLayoutMetrics");
    const css = m.cssVisualViewport ?? { clientWidth: 1280, clientHeight: 800 };
    const dpr =
      m.visualViewport && css.clientWidth
        ? Math.max(1, m.visualViewport.clientWidth / css.clientWidth)
        : 1;
    return {
      width: Math.round(css.clientWidth),
      height: Math.round(css.clientHeight),
      dpr: Math.round(dpr * 100) / 100,
    };
  }

  private screencast(s: Stream) {
    const ratio = s.viewport.width ? s.viewport.height / s.viewport.width : 1;
    return this.d.cdp.send(s.tabId, "Page.startScreencast", {
      format: "jpeg",
      quality: s.quality,
      maxWidth: s.maxWidth,
      maxHeight: Math.max(MIN_WIDTH, Math.round(s.maxWidth * Math.max(ratio, 1))),
      everyNthFrame: 1,
    });
  }

  /** New quality / size: restart the screencast, at most once a second. */
  private async restart(s: Stream) {
    if (this.now() - s.lastRestart < RESTART_GAP_MS) return;
    s.lastRestart = this.now();
    await this.d.cdp.send(s.tabId, "Page.stopScreencast").catch(() => undefined);
    if (this.streams.get(s.id) === s) await this.screencast(s).catch(() => undefined);
  }

  private onEvent(tabId: number, method: string, params: Record<string, unknown>) {
    if (method !== "Page.screencastFrame") return;
    // Ack at once, or Chrome stops sending frames.
    void this.d.cdp
      .send(tabId, "Page.screencastFrameAck", { sessionId: params.sessionId })
      .catch(() => undefined);
    for (const s of this.streams.values()) {
      if (s.tabId !== tabId) continue;
      if (s.pollTimer) clearTimeout(s.pollTimer);
      s.pollTimer = null;
      this.armWatchdog(s);
      const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
      if (meta?.deviceWidth && meta.deviceHeight)
        s.viewport = {
          ...s.viewport,
          width: Math.round(meta.deviceWidth),
          height: Math.round(meta.deviceHeight),
        };
      this.offer(s, { data: String(params.data ?? "") });
    }
  }

  private armWatchdog(s: Stream) {
    if (s.watchdog) clearTimeout(s.watchdog);
    s.watchdog = setTimeout(() => {
      s.watchdog = null;
      this.poll(s);
    }, FALLBACK_AFTER_MS);
  }

  /** No screencast frames: a screenshot every POLL_INTERVAL_MS until frames come back (onEvent clears the poll). */
  private poll(s: Stream) {
    if (this.streams.get(s.id) !== s || s.polling) return;
    s.polling = true;
    void this.d
      .screenshot(s.tabId, s.maxWidth, s.quality)
      .then(
        (data) => {
          if (this.streams.get(s.id) === s && !s.watchdog) this.offer(s, { data });
        },
        () => undefined,
      )
      .finally(() => {
        s.polling = false;
        if (this.streams.get(s.id) === s && !s.watchdog) {
          s.pollTimer = setTimeout(() => {
            s.pollTimer = null;
            this.poll(s);
          }, POLL_INTERVAL_MS);
        }
      });
  }

  private offer(s: Stream, f: Frame) {
    if (!f.data) return;
    if (tooBig(f.data, MAX_FRAME_BYTES - 4096)) {
      s.quality = Math.max(MIN_QUALITY, s.quality - 15);
      s.maxWidth = Math.max(MIN_WIDTH, Math.round(s.maxWidth * 0.75));
      s.lastRestart = -Infinity;
      void this.restart(s);
      return;
    }
    s.pending = f; // a frame still waiting is replaced: the newest wins
    this.pump(s);
  }

  private pump(s: Stream) {
    if (!s.pending || this.streams.get(s.id) !== s) return;
    if (s.seq - s.acked >= MAX_IN_FLIGHT) {
      // Backpressure: keep only the latest frame and send less data.
      s.fastAcks = 0;
      if (s.quality > MIN_QUALITY && this.now() - s.lastRestart >= RESTART_GAP_MS) {
        s.quality = Math.max(MIN_QUALITY, s.quality - 10);
        void this.restart(s);
      }
      return;
    }
    const wait = s.lastEmit + s.minIntervalMs - this.now();
    if (wait > 0) {
      s.emitTimer ??= setTimeout(() => {
        s.emitTimer = null;
        this.pump(s);
      }, wait);
      return;
    }
    const f = s.pending;
    s.pending = null;
    s.lastEmit = this.now();
    const seq = ++s.seq;
    s.sentAt.set(seq, s.lastEmit);
    const size = jpegSizeB64(f.data) ?? { width: 0, height: 0 };
    const cursor = this.d.cursorOf?.(s.tabId);
    this.d.notify("stream.frame", {
      streamId: s.id,
      seq,
      tabId: s.tabId,
      data: f.data,
      width: size.width,
      height: size.height,
      viewport: s.viewport,
      ...(cursor ? { cursor } : {}),
      ts: s.lastEmit,
    });
  }
}
