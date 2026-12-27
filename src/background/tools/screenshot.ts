// Pictures of a page: what is on the screen, or the whole document. The user may be looking at the tab, so taking one must not
// make it flicker, and Vixi's own bar and cursor must not be in it.
import { type Edge, takeOutEdge } from "../../shared/edge";
import { ToolError, type ToolFn } from "../dispatcher";
import { type CdpManager, CdpUnavailable } from "./cdp";
import {
  MAX_SCREENSHOT_B64,
  type ToolDeps,
  mapCdpError,
  needsDebugger,
  num,
  tabTool,
} from "./common";
import { jpegSizeB64, pngSizeB64 } from "./jpeg";
import { agentCall } from "./page";
import { afterDrag, assertAllowedTab, assertScriptable, sleep, tabUrl } from "./tabs";

interface LayoutMetrics {
  cssVisualViewport?: {
    pageX: number;
    pageY: number;
    clientWidth: number;
    clientHeight: number;
    scale?: number;
  };
  visualViewport?: { clientWidth: number };
  cssContentSize?: { width: number; height: number };
  contentSize?: { width: number; height: number };
}

/** The viewport, or the whole document with `fullPage`. */
export async function cdpScreenshot(
  cdp: CdpManager,
  tabId: number,
  o: {
    fullPage: boolean;
    maxWidth?: number;
    /** How large to make it, of its usual size (up to 1). */
    size?: number;
    viewport?: { w: number; h: number };
    out?: { scale: number };
    highRes?: boolean;
    /** The indicator, seen from here: the red edge that is in the picture, and how to take the rest off the screen and back. */
    indicator?: { edge: Edge | null; clear: () => Promise<void>; restore: () => void };
  },
  signal: AbortSignal,
) {
  const m = await cdp.send<LayoutMetrics>(tabId, "Page.getLayoutMetrics");
  const vv = m.cssVisualViewport ?? { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 };
  const content = m.cssContentSize ??
    m.contentSize ?? { width: vv.clientWidth, height: vv.clientHeight };
  const ratio =
    m.visualViewport && vv.clientWidth ? m.visualViewport.clientWidth / vv.clientWidth : undefined;
  const dpr = Math.max(1, ratio ?? 1);
  const clip = o.fullPage
    ? {
        x: 0,
        y: 0,
        width: Math.ceil(Math.max(content.width, vv.clientWidth)),
        height: Math.ceil(Math.min(Math.max(content.height, vv.clientHeight), 16_384)),
      }
    : { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
  // Images come out in CSS pixels (so x,y read off the image work for browser.click), smaller when needed.
  // `scale` is per device pixel: the picture is clip.width * scale * dpr pixels wide. highRes keeps the screen's own pixels.
  let scale = o.highRes ? 1 : 1 / dpr;
  const area = clip.width * clip.height;
  if (!o.highRes && area > 4_000_000) scale *= Math.sqrt(4_000_000 / area);
  if (!o.highRes && o.maxWidth && clip.width * scale * dpr > o.maxWidth)
    scale = o.maxWidth / (clip.width * dpr);
  scale *= o.size ?? 1;
  // A picture too large for a model is scaled down, not refused.
  const limit = o.highRes ? HIGH_RES_B64 : MAX_SCREENSHOT_B64;
  let quality = 75;
  if (o.viewport) {
    o.viewport.w = Math.round(vv.clientWidth);
    o.viewport.h = Math.round(vv.clientHeight);
  }
  const beyond =
    clip.x < vv.pageX ||
    clip.y < vv.pageY ||
    clip.x + clip.width > vv.pageX + vv.clientWidth + 0.5 ||
    clip.y + clip.height > vv.pageY + vv.clientHeight + 0.5;
  // A clip makes Chrome capture under an emulated pixel ratio: on a Retina screen the page re-renders at 1x and back
  // around every capture, and heavy pages visibly flash. What is on screen is captured as it is and cropped here.
  if (
    !beyond &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap !== "undefined"
  ) {
    const type = o.highRes ? "image/png" : "image/jpeg";
    const take = async () => {
      const raw = await cdp.send<{ data: string }>(tabId, "Page.captureScreenshot", {
        format: o.highRes ? "png" : "jpeg",
        ...(!o.highRes ? { quality: 92 } : {}),
        fromSurface: true,
      });
      o.indicator?.restore(); // now, and not after the picture has been worked on
      return createImageBitmap(await (await fetch(`data:${type};base64,${raw.data}`)).blob());
    };
    let shot: ImageBitmap | OffscreenCanvas = await take();
    try {
      // Captured pixels per CSS pixel. The picture's width says it only without a scrollbar, which is in the picture too.
      const k = ratio ? ratio * (vv.scale ?? 1) : shot.width / Math.max(1, vv.clientWidth);
      if (o.indicator?.edge) {
        const all = new OffscreenCanvas(shot.width, shot.height);
        const g = all.getContext("2d", { willReadFrequently: true })!;
        g.drawImage(shot, 0, 0);
        shot.close();
        shot = all;
        if (!takeOutEdge(g, o.indicator.edge, k)) {
          await o.indicator.clear();
          shot = await take();
        }
      }
      const crop = {
        x: (clip.x - vv.pageX) * k,
        y: (clip.y - vv.pageY) * k,
        w: Math.min(shot.width, clip.width * k),
        h: Math.min(shot.height, clip.height * k),
      };
      let data = "";
      for (let i = 0; i < 6; i++) {
        if (signal.aborted) throw signal.reason;
        const c = new OffscreenCanvas(
          Math.max(1, Math.round(clip.width * scale * dpr)),
          Math.max(1, Math.round(clip.height * scale * dpr)),
        );
        const g = c.getContext("2d")!;
        g.imageSmoothingQuality = "high";
        g.drawImage(shot, crop.x, crop.y, crop.w, crop.h, 0, 0, c.width, c.height);
        data = await blobToB64(
          await c.convertToBlob(o.highRes ? { type } : { type, quality: quality / 100 }),
        );
        if (data.length <= limit) break;
        scale *= Math.sqrt(limit / data.length) * 0.9;
        if (!o.highRes) quality = Math.max(35, quality - 8);
      }
      if (data.length > limit)
        throw new ToolError("invalid", "the screenshot is too large even after downscaling");
      if (o.out) o.out.scale = Math.round(scale * dpr * 100) / 100;
      return data;
    } finally {
      if ("close" in shot) shot.close();
    }
  }
  let data = "";
  for (let i = 0; i < 6; i++) {
    if (signal.aborted) throw signal.reason;
    const r = await cdp.send<{ data: string }>(tabId, "Page.captureScreenshot", {
      format: o.highRes ? "png" : "jpeg",
      ...(!o.highRes ? { quality } : {}),
      clip: { ...clip, scale },
      // Capturing beyond the viewport makes Chrome resize the page while it captures (visible on the user's screen, and a
      // heavy page redraws): only when the picture really reaches past what is on screen.
      captureBeyondViewport: beyond,
      fromSurface: true,
    });
    data = r.data;
    if (data.length <= limit) break;
    scale *= Math.sqrt(limit / data.length) * 0.9;
    if (!o.highRes) quality = Math.max(35, quality - 8);
  }
  if (data.length > limit)
    throw new ToolError("invalid", "the screenshot is too large even after downscaling");
  if (o.out) o.out.scale = Math.round(scale * dpr * 100) / 100;
  return data;
}

const HIGH_RES_B64 = 936_000;
const MAX_SHOT_WIDTH = 1568;

export async function blobToB64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let j = 0; j < buf.length; j += 0x8000)
    bin += String.fromCharCode(...buf.subarray(j, j + 0x8000));
  return btoa(bin);
}

type CaptureTabApi = typeof chrome.tabs & {
  captureTab?: (
    tabId: number,
    options?: { format?: "png" | "jpeg"; quality?: number; scale?: number },
  ) => Promise<string>;
};

/**
 * Fallback without the debugger: captures strictly by tab ID (Firefox / Zen `tabs.captureTab`).
 * Window-based `captureVisibleTab` is intentionally never used because a user tab switch mid-call would return another tab's pixels.
 */
export async function captureTabById(
  tabId: number,
  highRes: boolean,
  out: { scale: number; viewportOnly?: boolean },
  signal: AbortSignal,
  o: { fullPage?: boolean; size?: number; cdp?: CdpManager } = {},
): Promise<string> {
  const tabsApi = chrome.tabs as CaptureTabApi;
  if (typeof tabsApi.captureTab !== "function") {
    if (o.cdp) needsDebugger(o.cdp, tabId, "browser.screenshot");
    throw new ToolError(
      "not_allowed",
      "cannot safely capture this tab by ID without the debugger; read it with chrome_snapshot / chrome_read instead",
    );
  }
  signal.throwIfAborted();
  if (o.fullPage) out.viewportOnly = true;
  const cssWidth = await chrome.scripting
    ?.executeScript({
      target: { tabId },
      func: () => window.innerWidth,
    })
    .then((r) => (typeof r?.[0]?.result === "number" && r[0].result > 0 ? r[0].result : 0))
    .catch(() => 0);
  signal.throwIfAborted();
  const { t, url } = await afterDrag(async () => {
    const before = await chrome.tabs.get(tabId);
    assertScriptable(before);
    assertAllowedTab(before);
    const beforeUrl = tabUrl(before);
    signal.throwIfAborted();
    const dataUrl = await tabsApi.captureTab!(tabId, {
      format: highRes ? "png" : "jpeg",
      ...(!highRes ? { quality: 75 } : {}),
      ...(o.size && o.size < 1 ? { scale: o.size } : {}),
    });
    const after = await chrome.tabs.get(tabId);
    assertScriptable(after);
    assertAllowedTab(after);
    if (beforeUrl && tabUrl(after) && tabUrl(after) !== beforeUrl) {
      throw new ToolError(
        "outcome_unknown",
        "the tab navigated while taking the screenshot; inspect the page before retrying",
      );
    }
    return { t: after, url: dataUrl };
  }, signal);
  let b64 = url.slice(url.indexOf(",") + 1);
  const cap = highRes ? HIGH_RES_B64 : MAX_SCREENSHOT_B64;
  let width = ((highRes ? pngSizeB64(b64) : jpegSizeB64(b64)) ?? { width: 0 }).width;
  const pageWidth = cssWidth || t.width || 0;
  const targetWidth = pageWidth ? Math.min(pageWidth, MAX_SHOT_WIDTH) : MAX_SHOT_WIDTH;
  let s = !highRes && width > targetWidth ? targetWidth / width : 1;
  const quality = b64.length > cap ? 0.55 : 0.75;
  if (b64.length > cap) s = Math.min(s, Math.sqrt(cap / b64.length) * 0.9);
  if (s < 1 && typeof OffscreenCanvas !== "undefined") {
    const blob = await (await fetch(url)).blob();
    const bmp = await createImageBitmap(blob);
    try {
      for (let i = 0; i < 4; i++) {
        const c = new OffscreenCanvas(
          Math.max(1, Math.round(bmp.width * s)),
          Math.max(1, Math.round(bmp.height * s)),
        );
        c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
        b64 = await blobToB64(
          await c.convertToBlob(highRes ? { type: "image/png" } : { type: "image/jpeg", quality }),
        );
        width = c.width;
        if (b64.length <= cap) break;
        s *= 0.8;
      }
    } finally {
      bmp.close();
    }
  }
  if (b64.length > cap)
    throw new ToolError("invalid", "the screenshot is too large: take it without highRes");
  if (pageWidth && width) out.scale = Math.round((width / pageWidth) * 100) / 100;
  return b64;
}

export function screenshotTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp, workspace } = d;
  return {
    "browser.screenshot": tabTool(d, "browser.screenshot", {}, async (args, s) => {
      const id = s.t.id;
      const fullPage = args.full_page === true;
      const size = Math.min(1, Math.max(0.1, num(args.scale) ?? 1));
      // Choose CDP vs tab-ID capture before scrolling, so Gecko doesn't scroll to top when full_page is viewport-only.
      const useCdp = cdp.usable(id) && (await cdp.ensure(id));
      s.signal.throwIfAborted();
      // The whole page is drawn from its top, or what is fixed to the window would land in the middle of the picture.
      const from =
        fullPage && useCdp
          ? await agentCall<{ moved: boolean; pane: string | null }>(id, "top")
          : null;
      // The indicator must not be in the picture, and the user must not see the page flicker for it: only the bar and the
      // cursor make way, for as long as the capture takes.
      const viewport = { w: 0, h: 0 };
      const scaleOut: { scale: number; viewportOnly?: boolean } = { scale: 0 };
      let restored = false;
      const indicator = {
        edge: fullPage ? null : await workspace.still(id, s.t.active),
        clear: async () => {
          restored = false;
          await workspace.hide(id, true);
          await sleep(80, s.signal); // let the page paint
        },
        restore: () => {
          restored = true;
          void workspace.hide(id, false);
        },
      };
      try {
        if (!indicator.edge) await indicator.clear();
        let data: string;
        if (useCdp) {
          try {
            data = await cdpScreenshot(
              cdp,
              id,
              {
                fullPage,
                viewport,
                out: scaleOut,
                indicator,
                highRes: args.highRes === true,
                // Claude's own image limit (1568 px): wider pictures are resized again by the client, and their pixels stop
                // matching viewport coordinates without anyone saying so. Most viewports fit at scale 1.
                maxWidth: args.highRes ? undefined : MAX_SHOT_WIDTH,
                size,
              },
              s.signal,
            );
          } catch (e) {
            s.signal.throwIfAborted();
            if (e instanceof CdpUnavailable) needsDebugger(cdp, id, "browser.screenshot");
            mapCdpError(e, id);
          }
        } else {
          if (indicator.edge) await indicator.clear();
          data = await captureTabById(s.t.id, args.highRes === true, scaleOut, s.signal, {
            fullPage,
            size,
            cdp,
          });
        }
        const { width, height } = (args.highRes === true ? pngSizeB64 : jpegSizeB64)(data) ?? {
          width: 0,
          height: 0,
        };
        return {
          mime: args.highRes === true ? "image/png" : "image/jpeg",
          data,
          width,
          height,
          ...(viewport.w ? { viewport } : {}),
          ...(scaleOut.scale ? { scale: scaleOut.scale } : {}),
          ...(from?.pane
            ? {
                note: `the page scrolls inside a pane (ref ${from.pane}), so this shows only the part on the screen: scroll that pane for the rest`,
              }
            : scaleOut.viewportOnly
              ? {
                  note: "full_page capture needs the debugger; captured only the visible viewport by tab ID",
                }
              : {}),
        };
      } finally {
        if (from?.moved && !s.signal.aborted)
          await agentCall(id, "top", { back: true }).catch(() => undefined);
        if (!restored) await workspace.hide(id, false);
      }
    }),
  };
}
