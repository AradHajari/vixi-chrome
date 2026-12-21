// browser.record: a short filmstrip of a run (gif_creator's frames). While a tab is recording, every step that changes what the
// page shows adds one small JPEG frame (with the click point, so the cloud can draw a click indicator). The cloud pulls the frames
// one at a time (`frame`, each well under the 1 MB frame limit) and assembles the animated GIF (hermes_plugin/browser_record.py).
// Frames live in the service worker's memory only: a worker restart ends the recording (the next `frame` says so).
import { ToolError } from "../hnp";

export interface Frame {
  index: number;
  /** base64 JPEG. */
  data: string;
  width: number;
  height: number;
  /** CSS size of the viewport the picture was taken from (click x / y are in these units). */
  vw: number;
  vh: number;
  tool: string;
  at_ms: number;
  click?: { x: number; y: number };
}

interface Rec {
  frames: Frame[];
  startedAt: number;
  max: number;
  width: number;
  stopped: boolean;
  click?: { x: number; y: number };
}

/** Steps that change what the page shows (reads never add a frame). */
export const FRAME_TOOLS = new Set([
  "browser.click",
  "browser.type",
  "browser.press",
  "browser.select",
  "browser.scroll",
  "browser.navigate",
  "browser.drag",
  "browser.hover",
  "browser.form_input",
  "browser.upload",
  "browser.dialog",
  "browser.wait",
  "browser.evaluate",
  "browser.emulate",
]);

export const MAX_FRAMES = 60;

export type Capture = (
  tabId: number,
  width: number,
) => Promise<{ data: string; width: number; height: number; vw: number; vh: number }>;

class Recorder {
  private recs = new Map<number, Rec>();
  capture: Capture | null = null;

  active(tabId: number): boolean {
    const r = this.recs.get(tabId);
    return !!r && !r.stopped;
  }

  has(tabId: number): boolean {
    return this.recs.has(tabId);
  }

  noteClick(tabId: number, x: number, y: number): void {
    const r = this.recs.get(tabId);
    if (r && !r.stopped) r.click = { x: Math.round(x), y: Math.round(y) };
  }

  async start(tabId: number, o: { max?: number; width?: number } = {}): Promise<Frame> {
    this.recs.set(tabId, {
      frames: [],
      startedAt: Date.now(),
      max: Math.max(2, Math.min(o.max ?? 40, MAX_FRAMES)),
      width: Math.max(320, Math.min(o.width ?? 640, 1000)),
      stopped: false,
    });
    return this.snap(tabId, "start");
  }

  /** Adds a frame for the step `tool` (the oldest middle frame is dropped when the recording is full, so the first and last stay). */
  async snap(tabId: number, tool: string): Promise<Frame> {
    const r = this.recs.get(tabId);
    if (!r || r.stopped)
      throw new ToolError(
        "invalid",
        "this tab is not recording: run the record step with action=start first (a chrome_batch step)",
      );
    if (!this.capture) throw new ToolError("invalid", "recording is not available here");
    const shot = await this.capture(tabId, r.width);
    const click = r.click;
    r.click = undefined;
    const f: Frame = {
      index: 0,
      ...shot,
      tool: tool.replace(/^browser\./, ""),
      at_ms: Date.now() - r.startedAt,
      ...(click ? { click } : {}),
    };
    if (r.frames.length >= r.max) r.frames.splice(Math.floor(r.frames.length / 2), 1);
    r.frames.push(f);
    r.frames.forEach((x, i) => {
      x.index = i;
    });
    return f;
  }

  stop(tabId: number): number {
    const r = this.recs.get(tabId);
    if (!r)
      throw new ToolError(
        "invalid",
        "this tab has no recording: run the record step with action=start first (a chrome_batch step)",
      );
    r.stopped = true;
    return r.frames.length;
  }

  clear(tabId: number): void {
    this.recs.delete(tabId);
  }

  status(tabId: number) {
    const r = this.recs.get(tabId);
    return r
      ? {
          recording: !r.stopped,
          frames: r.frames.length,
          max: r.max,
          seconds: Math.round((Date.now() - r.startedAt) / 1000),
        }
      : { recording: false, frames: 0 };
  }

  frame(tabId: number, index: number): Frame {
    const r = this.recs.get(tabId);
    if (!r)
      throw new ToolError(
        "invalid",
        "no recording on this tab (the browser's background worker may have restarted: start again)",
      );
    const f = r.frames[index];
    if (!f) throw new ToolError("invalid", `no frame ${index} (there are ${r.frames.length})`);
    return f;
  }
}

export const recorder = new Recorder();
