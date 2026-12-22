import { describe, expect, it } from "vitest";
import { MAX_FRAME_BYTES } from "../src/background/connection";
import { cdpScreenshot } from "../src/background/tools/screenshot";

describe("cdpScreenshot", () => {
  it("scales a high-res PNG down until it fits one frame to the server, keeping PNG", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const cdp = {
      send: async (_tab: number, method: string, p: Record<string, unknown>) => {
        if (method === "Page.getLayoutMetrics")
          return {
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1600, clientHeight: 1200 },
          };
        calls.push(p);
        const { scale } = p.clip as { scale: number };
        return { data: "A".repeat(Math.round(2_400_000 * scale * scale)) }; // bytes grow with the pixel count
      },
    };
    const data = await cdpScreenshot(
      cdp as never,
      1,
      { fullPage: false, highRes: true },
      new AbortController().signal,
    );
    expect(data.length).toBeLessThan(MAX_FRAME_BYTES);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((c) => c.format === "png")).toBe(true);
  });

  it("keeps a Retina screen's own pixels for highRes", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const cdp = {
      send: async (_tab: number, method: string, p: Record<string, unknown>) => {
        if (method === "Page.getLayoutMetrics")
          return {
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
            visualViewport: { clientWidth: 1600 },
          };
        calls.push(p);
        return { data: "A" };
      },
    };
    const out = { scale: 0 };
    await cdpScreenshot(
      cdp as never,
      1,
      { fullPage: false, highRes: true, out },
      new AbortController().signal,
    );
    expect((calls[0]!.clip as { scale: number }).scale).toBe(1);
    expect(out.scale).toBe(2);
  });
});
