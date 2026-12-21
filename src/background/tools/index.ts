// The browser.* tools (docs/PROTOCOL.md), implemented with chrome.tabs/windows/tabGroups, chrome.scripting
// (page agent, every frame) and chrome.debugger (trusted input, screenshots, evaluate, DevTools logs) with fallbacks
// when the debugger cannot be used.
//
// This file: the core tools (tabs, open, close, activate, navigate, snapshot, text, click, type, press, select, scroll,
// screenshot, evaluate, wait). devtools.ts adds hover / dom / find / console / network / dialog / drag / upload / ...,
// manage.ts adds window and tab management. Every tool that targets a tab goes through `tabTool` (common.ts): the
// tab is adopted into Vixi's session (red "Vixi" tab group + in-page indicator) and brought to the front.
import { redactUrl, redactUrlFields } from "../../shared/redact";
import { type ToolArgs, ToolError, type ToolFn } from "../hnp";
import { MAX_FRAME_BYTES } from "../connection";
import { CdpDialogOpen, type CdpManager } from "./cdp";
import {
  type Scope,
  type ToolDeps,
  MAX_SCREENSHOT_B64,
  assertNotCovered,
  capJson,
  cdpClick,
  cdpPress,
  cdpType,
  cdpWheel,
  keySequence,
  leaveBlocked,
  num,
  isIllegalReturn,
  scriptPlan,
  str,
  tabInfo,
  tabTool,
  trusted,
  watchNewTabs,
  withCdp,
} from "./common";
import { jpegSizeB64, pngSizeB64 } from "./jpeg";
import { modMask, parseKey } from "./keymap";
import { agentCall, frameOf } from "./page";
import { snapshotWithFrames, textWithFrames, toTopCoords } from "./frames";
import { aim } from "./cursor";
import { devtoolsTools } from "./devtools";
import { extraTools } from "./extra";
import { recorder } from "./record";
import { manageTools, joinGroup } from "./manage";
import { GROUP_TITLE } from "../session";
import { normalizeUrl } from "./url";
import { PAGE_GUARD_ERROR, assertAllowedUrl, blockedError, pageGuardPrefix } from "./policy";
import {
  getTab,
  groupList,
  isRestrictedUrl,
  navigateAndWait,
  parseTabId,
  settle,
  showsErrorPage,
  sleep,
  tabUrl,
} from "./tabs";

export { MAX_EVAL_BYTES, MAX_SCREENSHOT_B64 } from "./common";
export type { ToolDeps } from "./common";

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

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Agent tabs open in the user's own window (last focused, never incognito); a window is created only when none is open. */
export function selectAgentWindow(
  windows: chrome.windows.Window[],
  lastFocusedId: number | undefined,
): chrome.windows.Window | undefined {
  const normal = windows.filter((w) => w.type === "normal" && !w.incognito);
  return normal.find((w) => w.id === lastFocusedId) ?? normal[0];
}

/** A background tab by default: the user keeps their visible tab; `foreground` selects it. */
export const agentTabCreateOptions = (
  url: string,
  windowId: number,
  foreground: boolean,
): chrome.tabs.CreateProperties => ({ url, windowId, active: foreground });

/** `rect` is in viewport CSS pixels (as the page agent reports boxes); `fullPage` captures the whole document. */
export async function cdpScreenshot(
  cdp: CdpManager,
  tabId: number,
  o: {
    fullPage: boolean;
    rect?: Rect;
    maxWidth?: number;
    quality?: number;
    maxB64?: number;
    viewport?: { w: number; h: number };
    scale?: number;
    out?: { scale: number };
    highRes?: boolean;
  },
  signal: AbortSignal,
) {
  const m = await cdp.send<LayoutMetrics>(tabId, "Page.getLayoutMetrics");
  const vv = m.cssVisualViewport ?? { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 };
  const content = m.cssContentSize ??
    m.contentSize ?? { width: vv.clientWidth, height: vv.clientHeight };
  const dpr =
    m.visualViewport && vv.clientWidth
      ? Math.max(1, m.visualViewport.clientWidth / vv.clientWidth)
      : 1;
  const clip = o.rect
    ? {
        x: Math.max(0, vv.pageX + o.rect.x),
        y: Math.max(0, vv.pageY + o.rect.y),
        width: Math.max(1, Math.ceil(o.rect.width)),
        height: Math.max(1, Math.ceil(o.rect.height)),
      }
    : o.fullPage
      ? {
          x: 0,
          y: 0,
          width: Math.ceil(Math.max(content.width, vv.clientWidth)),
          height: Math.ceil(Math.min(Math.max(content.height, vv.clientHeight), 16_384)),
        }
      : { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight };
  // Images come out in CSS pixels (so x,y read off the image work for browser.click), smaller when needed.
  // `scale` (0.1-4) is the picture's pixels per CSS pixel; a clip (zoom) with none is enlarged to about 900 px wide (at most 3x).
  const mul = Math.min(
    4,
    Math.max(
      0.1,
      o.scale ??
        (o.rect && !o.fullPage ? Math.min(3, Math.max(1, 900 / Math.max(1, clip.width))) : 1),
    ),
  );
  let scale = mul / dpr;
  const area = clip.width * clip.height;
  if (!o.highRes && area > 4_000_000) scale *= Math.sqrt(4_000_000 / area);
  // The live view asks for a small picture (max_w px wide, JPEG quality, at most max_b64 characters).
  if (!o.highRes && o.maxWidth && clip.width * scale > o.maxWidth) scale = o.maxWidth / clip.width;
  // A high-res PNG keeps full detail while it fits in one frame to the server; past that it is scaled down, not refused.
  const limit = o.highRes ? HIGH_RES_B64 : (o.maxB64 ?? MAX_SCREENSHOT_B64);
  let quality = o.quality ?? 75;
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
  if (!beyond && typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap !== "undefined") {
    const raw = await cdp.send<{ data: string }>(tabId, "Page.captureScreenshot", {
      format: o.highRes ? "png" : "jpeg",
      ...(!o.highRes ? { quality: 92 } : {}),
      fromSurface: true,
    });
    const type = o.highRes ? "image/png" : "image/jpeg";
    const shot = await createImageBitmap(await (await fetch(`data:${type};base64,${raw.data}`)).blob());
    try {
      const k = shot.width / Math.max(1, vv.clientWidth); // captured pixels per CSS pixel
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
      shot.close();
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

const HIGH_RES_B64 = MAX_FRAME_BYTES - 64_000;

async function blobToB64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let j = 0; j < buf.length; j += 0x8000) bin += String.fromCharCode(...buf.subarray(j, j + 0x8000));
  return btoa(bin);
}

/** Fallback without the debugger: only the visible tab of a window can be captured. */
async function visibleTabScreenshot(t: chrome.tabs.Tab, highRes = false): Promise<string> {
  if (!t.active)
    throw new ToolError(
      "invalid",
      "without the debugger only the selected tab can be captured, and Vixi does not select tabs on the user's screen: read it with chrome_snapshot / chrome_read instead (or ask the user to close DevTools on that tab)",
    );
  const url = await chrome.tabs.captureVisibleTab(t.windowId, {
    format: highRes ? "png" : "jpeg",
    ...(!highRes ? { quality: 75 } : {}),
  });
  let b64 = url.slice(url.indexOf(",") + 1);
  const cap = highRes ? HIGH_RES_B64 : MAX_SCREENSHOT_B64;
  if (b64.length > cap && typeof OffscreenCanvas !== "undefined") {
    const blob = await (await fetch(url)).blob();
    const bmp = await createImageBitmap(blob);
    let s = Math.sqrt(cap / b64.length) * 0.9;
    for (let i = 0; i < 4 && b64.length > cap; i++) {
      const c = new OffscreenCanvas(
        Math.max(1, Math.round(bmp.width * s)),
        Math.max(1, Math.round(bmp.height * s)),
      );
      c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
      b64 = await blobToB64(
        await c.convertToBlob(highRes ? { type: "image/png" } : { type: "image/jpeg", quality: 0.55 }),
      );
      s *= 0.8;
    }
  }
  if (b64.length > cap)
    throw new ToolError("invalid", "the screenshot is too large: take it without highRes");
  return b64;
}

/** Runs `p`; a page dialog that opens meanwhile (the action itself caused it) is not a failure of the action. */
export async function allowDialog<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof CdpDialogOpen) return undefined;
    throw e;
  }
}

/** Wheel deltas (CSS px) of a scroll call with a point: `amount` ticks of 100 px (default 3) in `direction`, or dx / dy. null: top / bottom or no movement. */
function wheelOf(args: ToolArgs): { dx: number; dy: number } | null {
  const dy = num(args.dy);
  const dx = num(args.dx);
  if (dy != null || dx != null) return { dx: dx ?? 0, dy: dy ?? 0 };
  const px = Math.round((num(args.amount) ?? 3) * 100);
  switch (str(args.direction)) {
    case "down":
      return { dx: 0, dy: px };
    case "up":
      return { dx: 0, dy: -px };
    case "right":
      return { dx: px, dy: 0 };
    case "left":
      return { dx: -px, dy: 0 };
    default:
      return null;
  }
}

export function createChromeTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp, agentTabs, session } = d;

  const afterAction = async (tabId: number, s: Scope) => {
    if (cdp.hasLog(tabId) && cdp.log(tabId).dialog) return {}; // a dialog blocks the page: do not wait for it
    const t = await settle(tabId, { signal: s.signal });
    return { url: t ? tabUrl(t) : "", title: t?.title ?? "" };
  };

  // One small frame of the tab for the recording (record.ts): the live view's way of capturing (indicator stays, no flicker).
  recorder.capture = async (tabId, width) => {
    const viewport = { w: 0, h: 0 };
    const data = await withCdp(
      cdp,
      tabId,
      () =>
        cdpScreenshot(
          cdp,
          tabId,
          { fullPage: false, maxWidth: width, quality: 50, maxB64: 160_000, viewport },
          new AbortController().signal,
        ),
      async () => {
        throw new ToolError(
          "not_allowed",
          "recording needs Chrome's debugger on this tab (it is not available right now)",
        );
      },
    );
    const size = jpegSizeB64(data) ?? { width: 0, height: 0 };
    return { data, width: size.width, height: size.height, vw: viewport.w, vh: viewport.h };
  };

  const tools: Record<string, ToolFn> = {
    "browser.tabs": async () => {
      const [tabs, focused, mine, groups] = await Promise.all([
        chrome.tabs.query({}),
        chrome.windows.getLastFocused().catch(() => null),
        agentTabs.ids(),
        chrome.tabGroups ? chrome.tabGroups.query({}).catch(() => []) : Promise.resolve([]),
      ]);
      const gt = new Map(groups.map((g) => [g.id, g.title ?? ""]));
      return {
        browser: d.browserName,
        tabs: tabs
          .filter((t) => t.id != null && t.id >= 0)
          .map((t) => ({
            tab: String(t.id),
            window: String(t.windowId),
            index: t.index,
            url: redactUrl(tabUrl(t)),
            title: t.title ?? "",
            // Only what is true, to keep a long tab list short.
            ...(t.active ? { active: true } : {}),
            ...(t.pinned ? { pinned: true } : {}),
            ...(t.audible ? { audible: true } : {}),
            ...(t.incognito ? { incognito: true } : {}),
            ...(t.groupId != null && t.groupId >= 0 ? { group: gt.get(t.groupId) ?? "" } : {}),
            ...(mine.has(t.id!) ? { agent: true } : {}),
            ...(session.stateOf(t.id!) ? { state: session.stateOf(t.id!) } : {}),
          })),
        groups: groupList(tabs, groups),
        focused_window: focused?.id != null ? String(focused.id) : null,
      };
    },

    "browser.open": async (args, ctx) => {
      const url = normalizeUrl(args.url);
      const foreground = args.inCurrentWindow === true || args.foreground === true;
      let windowId = parseTabId(args.window) ?? undefined;
      if (windowId == null) {
        const [windows, focused] = await Promise.all([
          chrome.windows.getAll().catch(() => []),
          chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null),
        ]);
        windowId = selectAgentWindow(windows, focused?.id)?.id;
      }
      const group = str(args.group) || GROUP_TITLE;
      let created: chrome.tabs.Tab | null = null;
      const t = await navigateAndWait(
        async () => {
          try {
            if (windowId == null) {
              const w = await chrome.windows.create({ url, focused: false });
              created = w?.tabs?.[0] ?? null;
              if (created?.id == null) throw new Error("Chrome did not return the new window tab");
            } else created = await chrome.tabs.create(agentTabCreateOptions(url, windowId, foreground));
          } catch (e) {
            throw new ToolError("invalid", `could not open ${url}: ${(e as Error).message}`);
          }
          await agentTabs.add(created.id!);
          await agentTabs.setCurrent(created.id!);
          // Grouped as soon as it exists, so it never sits loose in the user's tab strip while loading.
          await joinGroup([created.id!], group, group === GROUP_TITLE ? "red" : undefined).catch(
            () => undefined,
          );
          await session.enter(created.id!, "browser.open", {
            opened: true,
            focus: foreground,
          });
          return created.id!;
        },
        { signal: ctx.signal },
      );
      const id = (created as chrome.tabs.Tab | null)?.id ?? -1;
      await leaveBlocked(d, t, id, true);
      if (await showsErrorPage(t)) {
        // The site did not load (Chrome's error page): that is a failed open, not an opened page. Close the empty error tab.
        await chrome.tabs.remove(id).catch(() => undefined);
        await agentTabs.remove(id);
        await session.onTabRemoved(id);
        d.cdp.forget(id);
        throw new ToolError(
          "unreachable",
          "The site didn't load (the address may be mistyped, or the site is down or offline).",
        );
      }
      await session.pushOverlay(id);
      return { ...tabInfo(t, id), opened: true, group };
    },

    "browser.close": tabTool(
      d,
      "browser.close",
      { restricted: true, noAdopt: true, noActivity: true, dialogOk: true, closeOwn: true },
      async (_a, s) => {
        const id = s.t.id;
        await chrome.tabs.remove(id);
        await agentTabs.remove(id);
        await session.onTabRemoved(id);
        cdp.forget(id);
        return { closed: true, tab_closed: true };
      },
    ),

    "browser.activate": tabTool(
      d,
      "browser.activate",
      { restricted: true, noActivity: true, dialogOk: true },
      async (_a, s) => {
        await session.focusTab(s.t.id);
        return { tab: String(s.t.id), window: String(s.t.windowId) };
      },
    ),

    "browser.navigate": tabTool(d, "browser.navigate", {}, async (args, s) => {
      const id = s.t.id;
      const action = str(args.action);
      let act: () => Promise<number>;
      if (args.url != null && args.url !== "") {
        const url = normalizeUrl(args.url);
        act = async () => {
          await chrome.tabs.update(id, { url });
          return id;
        };
      } else if (action === "back" || action === "forward" || action === "reload") {
        act = async () => {
          if (action === "reload") {
            await chrome.tabs.reload(id, { bypassCache: args.hard === true });
            return id;
          }
          const step = action === "back" ? -1 : 1;
          // chrome.tabs.goBack skips entries Chrome marks "skippable" (pages that navigated without a user
          // gesture, e.g. every extension-driven navigation); the debugger's history walks the real list.
          await withCdp(
            cdp,
            id,
            async () => {
              const h = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
                id,
                "Page.getNavigationHistory",
              );
              const entry = h.entries[h.currentIndex + step];
              if (!entry)
                throw new ToolError(
                  "invalid",
                  `${action}: there is no ${action === "back" ? "previous" : "next"} page in this tab's history`,
                );
              await cdp.send(id, "Page.navigateToHistoryEntry", { entryId: entry.id });
            },
            async () => {
              try {
                await (step < 0 ? chrome.tabs.goBack(id) : chrome.tabs.goForward(id));
              } catch {
                const cur = await getTab(id).catch(() => null);
                if (cur) assertAllowedUrl(tabUrl(cur));
                await chrome.scripting
                  .executeScript({
                    target: { tabId: id },
                    world: "MAIN",
                    func: (n: number) => history.go(n),
                    args: [step],
                  })
                  .catch((e: Error) => {
                    throw new ToolError("invalid", `${action}: ${e.message}`);
                  });
              }
            },
          );
          return id;
        };
      } else throw new ToolError("invalid", "pass url, or action back / forward / reload");
      await aim(d, id, "navigate", args, { wait: false });
      const after = await navigateAndWait(act, { signal: s.signal });
      await leaveBlocked(d, after, id, false);
      return tabInfo(after, id);
    }),

    "browser.snapshot": tabTool(d, "browser.snapshot", {}, async (args, s) => {
      const max =
        num(args.max_chars) && (args.max_chars as number) > 0 ? (args.max_chars as number) : 20_000;
      const { frameId, args: fa } = frameOf(args);
      const r = await agentCall<{
        url: string;
        title: string;
        snapshot: string;
        truncated: boolean;
        iframes?: number;
      }>(
        s.t.id,
        "snapshot",
        {
          max_chars: max,
          ref: fa.ref,
          selector: fa.selector,
          filter: args.interactiveOnly === true ? "interactive" : args.filter,
          depth: num(args.depth),
        },
        frameId,
      );
      const scoped = args.ref != null || args.selector != null;
      const exp =
        args.frames === false || frameId !== 0 || scoped
          ? null
          : await snapshotWithFrames(s.t.id, r, max, {
              filter: args.interactiveOnly === true ? "interactive" : str(args.filter) || undefined,
              depth: num(args.depth),
            }).catch(() => null);
      return {
        tab: String(s.t.id),
        url: redactUrl(r.url),
        title: r.title,
        snapshot: exp ? exp.snapshot : r.snapshot,
        truncated: exp ? exp.truncated : r.truncated,
        ...(exp?.frames ? { frames_included: true } : {}),
      };
    }),

    "browser.text": tabTool(d, "browser.text", {}, async (args, s) => {
      const max =
        num(args.max_chars) && (args.max_chars as number) > 0 ? (args.max_chars as number) : 40_000;
      const { frameId, args: fa } = frameOf(args);
      const r = await agentCall<{
        url: string;
        title: string;
        text: string;
        truncated: boolean;
        total_chars?: number;
        next_offset?: number;
        iframes?: number;
      }>(
        s.t.id,
        "text",
        {
          max_chars: max,
          ref: fa.ref,
          selector: fa.selector,
          offset: num(args.offset),
          main: args.main === true,
        },
        frameId,
      );
      const scoped = args.ref != null || args.selector != null;
      let text = r.text;
      let truncated = r.truncated;
      if (args.frames !== false && frameId === 0 && !scoped && r.iframes && !num(args.offset)) {
        const x = await textWithFrames(s.t.id, r.text, max).catch(() => null);
        if (x) {
          text = x.text;
          truncated = truncated || x.truncated;
        }
      }
      return {
        tab: String(s.t.id),
        url: redactUrl(r.url),
        title: r.title,
        text,
        truncated,
        total_chars: r.total_chars,
        next_offset: r.next_offset,
        ...((r as { main?: string }).main ? { main: (r as { main?: string }).main } : {}),
      };
    }),

    "browser.click": tabTool(d, "browser.click", {}, async (args, s) => {
      const id = s.t.id;
      const button = str(args.button) || "left";
      const double = args.double === true;
      const clicks = Math.min(3, Math.max(0, Math.floor(num(args.clicks) ?? 0))); // 1 / 2 / 3 (triple); `double` is 2
      const modifiers = modMask(args.modifiers); // validated first: a bad name must not click
      const byPoint = args.ref == null && !args.selector;
      if (byPoint && (typeof args.x !== "number" || typeof args.y !== "number"))
        throw new ToolError("invalid", "pass ref, selector, or x and y");
      const { frameId, args: fa } = frameOf(args);
      const target = { ref: fa.ref, selector: fa.selector };
      const watch = watchNewTabs(d, id);
      await watch.ready;
      let created: Array<{ tab: string; url: string; title: string }> = [];
      let hit = "";
      try {
        await allowDialog(
          trusted(d, id, 3600, async () => {
            await aim(d, id, "click", args, { signal: s.signal });
            return withCdp(
              cdp,
              id,
              async () => {
                let x = args.x as number;
                let y = args.y as number;
                if (!byPoint) {
                  const r = await agentCall<{
                    x: number;
                    y: number;
                    in_viewport: boolean;
                    width: number;
                    height: number;
                    covered: string | null;
                  }>(id, "resolve", target, frameId);
                  assertNotCovered(r.covered, args.force);
                  if (!r.in_viewport || (r.width === 0 && r.height === 0)) {
                    await agentCall(
                      id,
                      "click",
                      { ...target, button, double, clicks, modifiers: args.modifiers },
                      frameId,
                    ); // not on screen: synthetic click
                    return;
                  }
                  x = r.x;
                  y = r.y;
                  if (frameId) ({ x, y } = await toTopCoords(id, frameId, x, y));
                }
                if (byPoint)
                  hit = await agentCall<{ hit: string }>(id, "at", { x, y })
                    .then((r) => r.hit)
                    .catch(() => "");
                recorder.noteClick(id, x, y);
                await cdpClick(cdp, id, x, y, button, double, clicks, modifiers);
              },
              async () => {
                await agentCall(
                  id,
                  "click",
                  byPoint
                    ? { x: args.x, y: args.y, button, double, clicks, modifiers: args.modifiers }
                    : { ...target, button, double, clicks, modifiers: args.modifiers },
                  frameId,
                );
              },
            );
          }),
        );
      } finally {
        created = await watch.collect(300).catch(() => []);
      }
      return {
        clicked: true,
        ...(hit ? { hit } : {}),
        ...(await afterAction(id, s)),
        ...(created.length
          ? {
              new_tabs: created,
              note: "The click opened a new tab; it is now in the Vixi group. Use that tab id to continue there.",
            }
          : {}),
      };
    }),

    "browser.type": tabTool(d, "browser.type", {}, async (args, s) => {
      const id = s.t.id;
      if (args.text == null) throw new ToolError("invalid", "text is required");
      const text = str(args.text);
      const clear = args.clear !== false;
      const submit = args.submit === true;
      const { frameId, args: fa } = frameOf(args);
      const target = fa.ref != null || fa.selector ? { ref: fa.ref, selector: fa.selector } : {};
      await allowDialog(
        trusted(d, id, 4600, async () => {
          await aim(d, id, "type", args, { signal: s.signal });
          return withCdp(
            cdp,
            id,
            async () => {
              if (target.ref != null || target.selector) {
                const r = await agentCall<{ covered: string | null }>(
                  id,
                  "resolve",
                  target,
                  frameId,
                );
                assertNotCovered(r.covered, args.force);
              }
              const f = await agentCall<{ editable: boolean; tag: string }>(
                id,
                "focus",
                { ...target, clear },
                frameId,
              );
              if (!f.editable)
                throw new ToolError("invalid", `the element (${f.tag}) does not accept text`);
              if (text) await cdpType(cdp, id, text);
              if (submit) await cdpPress(cdp, id, "Enter");
            },
            async () => {
              await agentCall(id, "type", { ...target, text, clear, submit }, frameId);
            },
          );
        }),
      );
      return { typed: true, ...(submit ? await afterAction(id, s) : {}) };
    }),

    "browser.press": tabTool(d, "browser.press", {}, async (args, s) => {
      const id = s.t.id;
      const key = str(args.key);
      const keys = keySequence(key);
      keys.forEach((k) => parseKey(k)); // validate every key before pressing any
      const repeat = Math.max(1, Math.min(100, Math.floor(num(args.repeat) ?? 1)));
      const watch = watchNewTabs(d, id);
      await watch.ready;
      let created: Array<{ tab: string; url: string; title: string }> = [];
      try {
        await allowDialog(
          trusted(d, id, 2500, async () => {
            await aim(d, id, "press", args, { wait: false });
            return withCdp(
              cdp,
              id,
              async () => {
                for (let r = 0; r < repeat; r++) for (const k of keys) await cdpPress(cdp, id, k);
              },
              async () => {
                await agentCall(id, "press", { key, repeat });
              },
            );
          }),
        );
      } finally {
        created = await watch.collect(300).catch(() => []);
      }
      const nav = /(^|\+)(Enter|Return)$/i.test(keys[keys.length - 1]!)
        ? await afterAction(id, s)
        : {};
      return {
        pressed: true,
        ...(repeat > 1 ? { repeat } : {}),
        ...nav,
        ...(created.length ? { new_tabs: created } : {}),
      };
    }),

    "browser.select": tabTool(d, "browser.select", {}, async (args, s) => {
      if (args.value == null && args.label == null)
        throw new ToolError("invalid", "pass value or label");
      const { frameId, args: fa } = frameOf(args);
      await aim(d, s.t.id, "select", args, { signal: s.signal });
      const r = await agentCall<{ selected: string }>(
        s.t.id,
        "select",
        { ref: fa.ref, selector: fa.selector, value: args.value, label: args.label },
        frameId,
      );
      return { selected: r.selected };
    }),

    "browser.scroll": tabTool(d, "browser.scroll", {}, async (args, s) => {
      const { frameId, args: fa } = frameOf(args);
      const id = s.t.id;
      await aim(d, id, "scroll", args, { scrollTo: false, wait: false });
      const at =
        fa.ref == null && !fa.selector && num(args.x) != null && num(args.y) != null
          ? { x: num(args.x)!, y: num(args.y)! }
          : null;
      const call = {
        direction: args.direction,
        to: args.to,
        dy: num(args.dy),
        dx: num(args.dx),
        ref: fa.ref,
        selector: fa.selector,
        x: at?.x,
        y: at?.y,
        amount: num(args.amount),
      };
      // A wheel at a point is a real wheel there (pages that listen to it, virtual lists, maps), then the pane's position is read back.
      const wheel = at ? wheelOf(args) : null;
      if (at && wheel) {
        const done = await withCdp(
          cdp,
          id,
          async () => {
            await cdpWheel(cdp, id, at.x, at.y, wheel.dx, wheel.dy);
            await sleep(160, s.signal);
            return true;
          },
          async () => false,
        );
        if (done)
          return {
            ...((await agentCall(id, "scroll", { x: at.x, y: at.y, dy: 0 }, frameId)) as Record<
              string,
              unknown
            >),
            wheel: true,
          };
      }
      return agentCall(id, "scroll", call, frameId);
    }),

    "browser.screenshot": tabTool(d, "browser.screenshot", {}, async (args, s) => {
      const id = s.t.id;
      const fullPage = args.full_page === true;
      const scoped = args.ref != null || !!args.selector;
      let rect: Rect | undefined;
      if (scoped) {
        const { frameId, args: fa } = frameOf(args);
        const r = await agentCall<{ x: number; y: number; width: number; height: number }>(
          id,
          "resolve",
          { ref: fa.ref, selector: fa.selector, scroll: true },
          frameId,
        );
        let cx = r.x;
        let cy = r.y;
        if (frameId) ({ x: cx, y: cy } = await toTopCoords(id, frameId, cx, cy));
        if (r.width < 1 || r.height < 1)
          throw new ToolError("invalid", "that element has no visible size to screenshot");
        rect = { x: cx - r.width / 2, y: cy - r.height / 2, width: r.width, height: r.height };
      } else if (args.clip && typeof args.clip === "object") {
        const c = args.clip as Record<string, unknown>;
        if ([c.x, c.y, c.width, c.height].every((n) => typeof n === "number"))
          rect = {
            x: c.x as number,
            y: c.y as number,
            width: c.width as number,
            height: c.height as number,
          };
      }
      // The indicator must not be in the picture: hide it, let the page paint, capture, show it again. The live view's pictures
      // (`live`, a few a second) keep it: hiding it that often would make it flicker on the user's screen.
      const live = args.live === true;
      const small = live
        ? {
            maxWidth: Math.min(2000, num(args.max_w) ?? 960),
            quality: Math.min(90, Math.max(20, num(args.quality) ?? 55)),
            maxB64: Math.min(MAX_SCREENSHOT_B64, num(args.max_b64) ?? 270_000),
          }
        : {};
      const viewport = { w: 0, h: 0 };
      const scale = num(args.scale);
      const scaleOut = { scale: 0 };
      if (!live) await session.hide(id, true);
      try {
        if (!live) await sleep(80, s.signal);
        const data = await withCdp(
          cdp,
          id,
          () =>
            cdpScreenshot(
              cdp,
              id,
              {
                fullPage,
                rect,
                ...small,
                viewport,
                scale,
                out: scaleOut,
                highRes: args.highRes === true,
                maxWidth: args.highRes ? undefined : live ? small.maxWidth : 1280,
              },
              s.signal,
            ),
          () => visibleTabScreenshot(s.t, args.highRes === true),
        );
        const size = (args.highRes === true ? pngSizeB64(data) : jpegSizeB64(data)) ?? {
          width: 0,
          height: 0,
        };
        return {
          mime: args.highRes === true ? "image/png" : "image/jpeg",
          data,
          width: size.width,
          height: size.height,
          ...(viewport.w ? { viewport } : {}),
          ...(scaleOut.scale ? { scale: scaleOut.scale } : {}),
          ...(live ? { cursor_in_frame: true } : {}),
          ...(rect
            ? {
                clip: {
                  x: Math.round(rect.x),
                  y: Math.round(rect.y),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height),
                },
              }
            : {}),
        };
      } finally {
        if (!live) await session.hide(id, false);
      }
    }),

    "browser.evaluate": tabTool(d, "browser.evaluate", {}, async (args, s) => {
      if (!(await d.allowEvaluate()))
        throw new ToolError(
          "not_allowed",
          "page scripts are turned off in Vixi AI for Chrome options",
        );
      const id = s.t.id;
      const expression = str(args.expression);
      if (!expression.trim()) throw new ToolError("invalid", "expression is required");
      const value = await allowDialog(
        withCdp(
          cdp,
          id,
          async () => {
            const run = (plan: { expression: string; repl: boolean }) => cdp.send<{
              result: {
                type: string;
                value?: unknown;
                description?: string;
                unserializableValue?: string;
              };
              exceptionDetails?: { text?: string; exception?: { description?: string } };
            }>(
              // The guard runs in the same document as the script, so a navigation between the tab check and this call cannot get around it.
              id,
              "Runtime.evaluate",
              {
                expression: pageGuardPrefix() + plan.expression,
                returnByValue: true,
                awaitPromise: true,
                userGesture: true,
                ...(plan.repl ? { replMode: true } : {}),
              },
            );
            let r = await run(scriptPlan(expression));
            if (isIllegalReturn(r.exceptionDetails?.exception?.description))
              r = await run(scriptPlan(expression, true));
            if (r.exceptionDetails) {
              if ((r.exceptionDetails.exception?.description ?? "").includes(PAGE_GUARD_ERROR))
                throw blockedError();
              throw new ToolError(
                "invalid",
                `page script error: ${(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "exception").slice(0, 2000)}`,
              );
            }
            if (r.result.unserializableValue != null) return r.result.unserializableValue;
            return r.result.type === "undefined" ? null : (r.result.value ?? null);
          },
          async () => {
            // No injected-script fallback: Chrome Web Store policy forbids eval() of a string that came from the network, and
            // only the Debugger API is exempt. Without the debugger on this tab, evaluate is off.
            throw new ToolError(
              "not_allowed",
              "page scripts need Chrome's debugger, which isn't attached to this tab; use the other browser tools here",
            );
          },
        ),
      );
      return capJson(value === undefined ? null : value);
    }),

    "browser.record": tabTool(d, "browser.record", { noActivity: true }, async (args, s) => {
      const id = s.t.id;
      const action = str(args.action) || "status";
      switch (action) {
        case "start": {
          await recorder.start(id, { max: num(args.max_frames), width: num(args.width) });
          return {
            ...recorder.status(id),
            recording: true,
            note: "Every step that changes the page now adds a frame (max 60, the middle ones are dropped when full). Run the record step with action=export when done.",
          };
        }
        case "stop":
          return { recording: false, frames: recorder.stop(id) };
        case "status":
          return recorder.status(id);
        case "clear":
          recorder.clear(id);
          return { cleared: true };
        case "frame":
          return { ...recorder.frame(id, num(args.index) ?? 0) };
        default:
          throw new ToolError("invalid", "action must be start, stop, export, status or clear");
      }
    }),

    "browser.wait": async (args, ctx) => {
      const timeout =
        typeof args.timeout_ms === "number" && args.timeout_ms > 0
          ? Math.min(args.timeout_ms, 120_000)
          : 10_000;
      const started = Date.now();
      const conds = ["text", "selector", "gone", "url_contains", "network_idle"].filter(
        (k) => args[k] != null && args[k] !== false,
      );
      if (!conds.length) {
        const ms = typeof args.ms === "number" ? Math.max(0, Math.min(args.ms, 120_000)) : NaN;
        if (Number.isNaN(ms))
          throw new ToolError(
            "invalid",
            "pass text, selector, gone, url_contains, network_idle or ms",
          );
        if (args.tab != null) await getTab(args.tab);
        await sleep(ms, ctx.signal);
        return { found: true, waited_ms: Date.now() - started };
      }
      return tabTool(d, "browser.wait", {}, async (a, s) => {
        const id = s.t.id;
        for (;;) {
          let ok = true;
          let detail: Record<string, unknown> = {};
          try {
            if (a.text != null)
              ok = ok && (await agentCall<{ found: boolean }>(id, "check", { text: a.text })).found;
            if (a.selector != null)
              ok =
                ok &&
                (await agentCall<{ found: boolean }>(id, "check", { selector: a.selector })).found;
            if (a.gone != null)
              ok =
                ok &&
                !(await agentCall<{ found: boolean }>(id, "check", { selector: a.gone })).found;
          } catch (e) {
            if (
              e instanceof ToolError &&
              (e.code === "invalid" || e.code === "no_tab" || e.code === "restricted_url") &&
              /bad selector|no_tab|restricted|pass text/i.test(`${e.code} ${e.message}`)
            )
              throw e;
            ok = false; // page in between documents: keep waiting
          }
          const cur = await getTab(id).catch(() => null);
          if (a.url_contains != null) ok = ok && !!cur && tabUrl(cur).includes(str(a.url_contains));
          if (a.network_idle === true) {
            // Only an attached debugger sees requests; without one, "nothing in flight" would be a guess.
            if (!(await cdp.ensure(id)))
              throw new ToolError(
                "not_allowed",
                "network_idle needs Chrome's debugger on this tab (it is not available right now): wait for text or a selector instead",
              );
            const log = cdp.log(id);
            const quiet =
              log.inflight.size === 0 && Date.now() - Math.max(log.lastNetAt, log.attachedAt) > 600;
            ok = ok && quiet;
            detail = { inflight: log.inflight.size };
          }
          const waited = Date.now() - started;
          if (ok || waited >= timeout)
            return {
              found: ok,
              waited_ms: waited,
              ...detail,
              ...(cur ? { url: redactUrl(tabUrl(cur)), title: cur.title ?? "" } : {}),
            };
          await sleep(Math.min(250, timeout - waited), s.signal);
        }
      })(args as ToolArgs, ctx);
    },
  };
  const all: Record<string, ToolFn> = {
    ...tools,
    ...devtoolsTools(d, afterAction),
    ...manageTools(d),
  };
  Object.assign(all, extraTools(d, all));
  // browser.evaluate returns exactly what the model's own script asked for; every other result is scrubbed here.
  for (const [name, fn] of Object.entries(all))
    if (name !== "browser.evaluate") all[name] = async (args, ctx) => redactUrlFields(await fn(args, ctx));
  return all;
}

export { isRestrictedUrl };
