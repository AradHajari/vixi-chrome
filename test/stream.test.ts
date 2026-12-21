import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_AFTER_MS, StreamManager } from "../src/background/stream";

type Listener = (tabId: number, method: string, params: Record<string, unknown>) => void;

function setup(screenshot = vi.fn(async () => "U0hPVA==")) {
  const sent: Array<[number, string, Record<string, unknown> | undefined]> = [];
  const listeners = new Set<Listener>();
  const notes: Array<[string, Record<string, unknown>]> = [];
  const cdp = {
    send: async <T>(tabId: number, method: string, params?: Record<string, unknown>) => {
      sent.push([tabId, method, params]);
      return (
        method === "Page.getLayoutMetrics"
          ? {
              cssVisualViewport: { clientWidth: 1000, clientHeight: 700 },
              visualViewport: { clientWidth: 2000 },
            }
          : {}
      ) as T;
    },
    listen: (fn: Listener) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const m = new StreamManager({
    cdp,
    screenshot,
    notify: (method, p) => notes.push([method, p as Record<string, unknown>]),
    resolveTab: async (tab) => (typeof tab === "number" ? tab : 7),
    cursorOf: () => ({ x: 5, y: 6 }),
  });
  let n = 0;
  const frame = (tabId = 7) => {
    for (const l of [...listeners])
      l(tabId, "Page.screencastFrame", { data: `RkI${n++}`, sessionId: n });
  };
  const frames = () => notes.filter(([k]) => k === "stream.frame").map(([, p]) => p);
  return { m, sent, listeners, notes, frame, frames, screenshot };
}

describe("live tab streaming", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts a jpeg screencast and answers with the viewport", async () => {
    const { m, sent, listeners } = setup();
    const r = await m.start({ maxWidth: 800, quality: 50 });
    expect(r).toEqual({
      streamId: expect.any(String),
      tabId: 7,
      viewport: { width: 1000, height: 700, dpr: 2 },
    });
    expect(sent.find(([, k]) => k === "Page.startScreencast")?.[2]).toMatchObject({
      format: "jpeg",
      quality: 50,
      maxWidth: 800,
    });
    expect(listeners.size).toBe(1);
    await m.stop(r.streamId, "stopped");
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0); // zero work with no stream
  });

  it("keeps at most 2 frames in flight and coalesces the rest to the newest", async () => {
    const { m, sent, frame, frames } = setup();
    const { streamId } = await m.start({ maxFps: 30 });
    for (let i = 0; i < 5; i++) {
      frame();
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(frames().map((f) => f.seq)).toEqual([1, 2]);
    expect(sent.filter(([, k]) => k === "Page.screencastFrameAck")).toHaveLength(5); // CDP acked every frame at once
    expect(frames()[0]).toMatchObject({
      streamId,
      tabId: 7,
      viewport: { width: 1000, height: 700, dpr: 2 },
      cursor: { x: 5, y: 6 },
    });
    m.ack(streamId, 1);
    expect(frames().map((f) => f.data)).toEqual(["RkI0", "RkI1", "RkI4"]); // the latest waiting frame, not the oldest
    expect(sent.filter(([, k]) => k === "Page.startScreencast").at(-1)?.[2]).toMatchObject({
      quality: 50,
    }); // backpressure lowered quality
    await m.stopAll("stopped");
  });

  it("throttles emission to maxFps", async () => {
    const { m, frame, frames } = setup();
    const { streamId } = await m.start({ maxFps: 10 });
    frame();
    m.ack(streamId, 1);
    frame();
    expect(frames()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(frames()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames()).toHaveLength(2);
    await m.stopAll("stopped");
  });

  it("falls back to screenshots after 1.5 s without screencast frames, and stops polling when frames resume", async () => {
    const { m, frame, frames, screenshot } = setup();
    const { streamId } = await m.start({});
    await vi.advanceTimersByTimeAsync(FALLBACK_AFTER_MS - 1);
    expect(screenshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(frames()[0]?.data).toBe("U0hPVA==");
    m.ack(streamId, 1);
    await vi.advanceTimersByTimeAsync(500);
    expect(screenshot).toHaveBeenCalledTimes(2); // <= 2 fps
    frame();
    await vi.advanceTimersByTimeAsync(1000);
    expect(screenshot).toHaveBeenCalledTimes(2);
    await m.stopAll("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends on tab close with stream.ended, and stays silent for socket_closed", async () => {
    const { m, notes, listeners } = setup();
    const { streamId } = await m.start({ tab: 3 });
    m.onTabGone(3, "tab_closed");
    await vi.advanceTimersByTimeAsync(0);
    expect(notes.at(-1)).toEqual(["stream.ended", { streamId, reason: "tab_closed" }]);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await m.start({ tab: 4 });
    const before = notes.length;
    await m.stopAll("socket_closed");
    expect(notes.length).toBe(before);
  });

  it("drops a frame that is too big and lowers quality and width", async () => {
    const { m, sent, listeners, frames } = setup();
    await m.start({ maxWidth: 1280, quality: 60 });
    for (const l of listeners)
      l(7, "Page.screencastFrame", { data: "A".repeat(1_000_000), sessionId: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames()).toHaveLength(0);
    expect(sent.filter(([, k]) => k === "Page.startScreencast").at(-1)?.[2]).toMatchObject({
      quality: 45,
      maxWidth: 960,
    });
    await m.stopAll("stopped");
  });

  it("a start still measuring when every stream stops (socket closed) leaves nothing running", async () => {
    const { m, listeners } = setup();
    const starting = m.start({});
    await m.stopAll("socket_closed");
    await expect(starting).rejects.toMatchObject({ code: "stopped" });
    expect(m.streams.size).toBe(0);
    expect(listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("two starts racing on one tab leave a single stream", async () => {
    const { m } = setup();
    const r = await Promise.allSettled([m.start({ tab: 7 }), m.start({ tab: 7 })]);
    expect(r.map((x) => x.status)).toEqual(["rejected", "fulfilled"]);
    expect(m.streams.size).toBe(1);
  });
});
