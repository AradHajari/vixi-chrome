// The browser.* tools (docs/PROTOCOL.md), implemented with chrome.tabs/windows/tabGroups, chrome.scripting
// (page agent, every frame) and chrome.debugger (trusted input, screenshots, evaluate, DevTools logs) with fallbacks
// when the debugger cannot be used.
//
// This file: the core tools (tabs, open, close, navigate, snapshot, text, click, type, press, select, scroll,
// screenshot, evaluate, wait). devtools.ts adds hover / dom / find / console / network / dialog / drag / upload,
// extra.ts adds batch, draw, mouse and handoff. Every tool that targets a tab goes through `tabTool` (common.ts):
// Workspace enforces policy and user controls (Stop / Take over) and shows the indicator without stealing focus.
import { redactUrl, redactUrlFields } from "../../shared/redact";
import { type ToolArgs, ToolError, type ToolFn } from "../dispatcher";
import { MAX_FRAME_BYTES } from "../connection";
import { GROUP_TITLE, type PopupWatcher } from "../workspace";
import { CdpDialogOpen, type CdpManager } from "./cdp";
import {
  type Scope,
  type ToolDeps,
  MAX_SCREENSHOT_B64,
  assertNotCovered,
  capJson,
  closeTab,
  cdpClick,
  cdpPress,
  cdpType,
  cdpWheel,
  keySequence,
  leaveBlocked,
  needsDebugger,
  num,
  isIllegalReturn,
  scriptPlan,
  settleFor,
  str,
  tabInfo,
  tabTool,
  trusted,
  withCdp,
  withKeysHeld,
} from "./common";
import { jpegSizeB64, pngSizeB64 } from "./jpeg";
import { modMask, parseKey } from "./keymap";
import { agentCall, agentCallAll, frameOf } from "./page";
import {
  focusedFrame,
  frameUnder,
  snapshotWithFrames,
  textWithFrames,
  toTopCoords,
} from "./frames";
import { aim, type Resolved } from "./cursor";
import { devtoolsTools } from "./devtools";
import { extraTools } from "./extra";
import { normalizeUrl } from "./url";
import { type Edge, takeOutEdge } from "../../shared/edge";
import { PAGE_GUARD_ERROR, assertAllowedUrl, blockedError, pageGuardPrefix } from "./policy";
import {
  groupList,
  isRestrictedUrl,
  navigateAndWait,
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

/** The viewport, or the whole document with `fullPage`. */
export async function cdpScreenshot(
  cdp: CdpManager,
  tabId: number,
  o: {
    fullPage: boolean;
    maxWidth?: number;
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
  // A high-res PNG keeps full detail while it fits in one frame to the server; past that it is scaled down, not refused.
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

const HIGH_RES_B64 = MAX_FRAME_BYTES - 64_000;
const MAX_SHOT_WIDTH = 1568;

async function blobToB64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let j = 0; j < buf.length; j += 0x8000)
    bin += String.fromCharCode(...buf.subarray(j, j + 0x8000));
  return btoa(bin);
}

/** Fallback without the debugger: only the visible tab of a window can be captured. */
async function visibleTabScreenshot(
  t: chrome.tabs.Tab,
  highRes: boolean,
  out: { scale: number },
): Promise<string> {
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
  let width = ((highRes ? pngSizeB64(b64) : jpegSizeB64(b64)) ?? { width: 0 }).width;
  const targetWidth = t.width ? Math.min(t.width, MAX_SHOT_WIDTH) : MAX_SHOT_WIDTH;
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
  if (t.width && width) out.scale = Math.round((width / t.width) * 100) / 100;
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

const WHEEL_READ_MS = 80;
const WHEEL_READS = 7;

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

/** Only the keys that press a link or button can open a tab; for the others (Tab, arrows, Meta+c) there is nothing to wait for. */
export function keyMayOpenPopup(spec: string): boolean {
  const p = parseKey(spec);
  return p.down.key === "Enter" || p.down.key === " ";
}

/** How long after a click or key press a page usually starts loading, and a tab it opens appears. */
const SETTLE_MS = 350;
const POPUP_MS = 300;

export function createChromeTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp, workspace } = d;

  const afterAction = async (tabId: number, s: Scope) => {
    if (cdp.hasLog(tabId) && cdp.log(tabId).dialog) return {}; // a dialog blocks the page: do not wait for it
    const t = await settle(tabId, { quietMs: settleFor(s, SETTLE_MS), signal: s.signal });
    return { url: t ? tabUrl(t) : "", title: t?.title ?? "" };
  };

  /**
   * The tabs an action opened, watched for until the page has settled and for at least POPUP_MS. Between batch steps this does
   * not wait unless one has already appeared, but the watcher runs its full time either way: a late popup still gives the
   * user their tab back.
   */
  const openedTabs = async (watch: PopupWatcher, s: Scope, settled?: Promise<unknown>) => {
    const all = Promise.all([sleep(POPUP_MS, s.signal), settled?.catch(() => undefined)])
      .then(() => watch.collect(0, s.signal))
      .finally(watch.stop);
    if (s.ctx.batch?.more) {
      all.catch(() => undefined);
      await sleep(settleFor(s, POPUP_MS), s.signal);
      if (!watch.caught()) return [];
    }
    return all;
  };

  const tools: Record<string, ToolFn> = {
    "browser.tabs": async () => {
      await workspace.load();
      const [tabs, focused, mine, groups] = await Promise.all([
        chrome.tabs.query({}),
        chrome.windows.getLastFocused().catch(() => null),
        workspace.ownedIds(),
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
            ...(workspace.stateOf(t.id!) ? { state: workspace.stateOf(t.id!) } : {}),
          })),
        groups: groupList(tabs, groups),
        focused_window: focused?.id != null ? String(focused.id) : null,
      };
    },

    "browser.open": async (args, ctx) => {
      const url = normalizeUrl(args.url);
      const foreground = args.foreground === true;
      const anchorTabId = num(args.anchor_tab);
      const discard = (id: number) => closeTab(d, id).catch(() => undefined);
      let createdId = -1;
      const t = await navigateAndWait(
        async () => {
          const created = await workspace.openTab(url, { foreground, anchorTabId });
          createdId = created.id!;
          return createdId;
        },
        { signal: ctx.signal },
      ).catch(async (e: unknown) => {
        if (createdId >= 0) await discard(createdId); // cancelled: the agent never learns the tab's id
        throw e;
      });
      await leaveBlocked(d, t, createdId, true);
      if (await showsErrorPage(t)) {
        await discard(createdId);
        throw new ToolError(
          "unreachable",
          "The site didn't load (the address may be mistyped, or the site is down or offline).",
        );
      }
      return { ...tabInfo(t, createdId), opened: true, group: GROUP_TITLE };
    },

    "browser.close": tabTool(
      d,
      "browser.close",
      { restricted: true, noAttach: true, noActivity: true, dialogOk: true, closeOwn: true },
      async (_a, s) => {
        await closeTab(d, s.t.id);
        return { closed: true, tab_closed: true };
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
                const cur = await workspace.resolveTab(id).catch(() => null);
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
      const exp =
        args.frames === false || frameId !== 0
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
      const watch = workspace.watchPopups(id);
      await watch.ready;
      let hit = "";
      let unseen = false;
      try {
        await allowDialog(
          trusted(d, id, 3600, async () => {
            const aimed = await aim(d, id, "click", args, {
              brief: !!s.ctx.batch,
              signal: s.signal,
            });
            return withCdp(
              cdp,
              id,
              async () => {
                let x = args.x as number;
                let y = args.y as number;
                if (!byPoint) {
                  const r = aimed ?? (await agentCall<Resolved>(id, "resolve", target, frameId));
                  assertNotCovered(r.covered, args.force);
                  unseen = r.width === 0 && r.height === 0;
                  if (!r.in_viewport || unseen) {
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
                  if (frameId && !aimed) ({ x, y } = await toTopCoords(id, frameId, x, y));
                }
                if (byPoint)
                  hit = await agentCall<{ hit: string }>(id, "at", { x, y })
                    .then((r) => r.hit)
                    .catch(() => "");
                await withKeysHeld(cdp, id, modifiers, () =>
                  cdpClick(cdp, id, x, y, button, double, clicks, modifiers),
                );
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
      } catch (e) {
        await watch.collect(POPUP_MS, s.signal).catch(() => []);
        throw e;
      }
      const settled = afterAction(id, s);
      const [created, after] = await Promise.all([openedTabs(watch, s, settled), settled]);
      return {
        clicked: true,
        ...(hit ? { hit } : {}),
        ...(unseen ? { note: "the element is hidden: clicked by script, not by mouse" } : {}),
        ...after,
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
        trusted(
          d,
          id,
          4600,
          async () => {
            const aimed = await aim(d, id, "type", args, {
              wait: false,
              brief: !!s.ctx.batch,
              signal: s.signal,
            });
            return withCdp(
              cdp,
              id,
              async () => {
                if (target.ref != null || target.selector) {
                  const r = aimed ?? (await agentCall<Resolved>(id, "resolve", target, frameId));
                  assertNotCovered(r.covered, args.force);
                }
                const focus = (frame: number) =>
                  agentCall<{ editable: boolean; tag: string }>(
                    id,
                    "focus",
                    { ...target, clear },
                    frame,
                  );
                let f = await focus(frameId);
                if (!f.editable && !frameId && /^i?frame$/.test(f.tag)) {
                  const inner = await focusedFrame(id);
                  if (inner) f = await focus(inner);
                }
                if (!f.editable)
                  throw new ToolError("invalid", `the element (${f.tag}) does not accept text`);
                if (text) await cdpType(cdp, id, text);
                if (submit) await cdpPress(cdp, id, "Enter");
              },
              async () => {
                await agentCall(id, "type", { ...target, text, clear, submit }, frameId);
              },
            );
          },
          [],
        ),
      );
      return {
        typed: true,
        ...(submit ? await afterAction(id, s) : {}),
      };
    }),

    "browser.press": tabTool(d, "browser.press", {}, async (args, s) => {
      const id = s.t.id;
      const key = str(args.key);
      const keys = keySequence(key);
      keys.forEach((k) => parseKey(k)); // validate every key before pressing any
      const repeat = Math.max(1, Math.min(100, Math.floor(num(args.repeat) ?? 1)));
      const watch = keys.some(keyMayOpenPopup) ? workspace.watchPopups(id) : null;
      await watch?.ready;
      try {
        await allowDialog(
          trusted(
            d,
            id,
            2500,
            async () => {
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
            },
            [],
          ),
        );
      } catch (e) {
        await watch?.collect(POPUP_MS, s.signal).catch(() => []);
        throw e;
      }
      const submits = /(^|\+)(Enter|Return)$/i.test(keys[keys.length - 1]!);
      const settled = submits ? afterAction(id, s) : undefined;
      const [created, nav] = await Promise.all([
        watch ? openedTabs(watch, s, settled) : [],
        settled ?? {},
      ]);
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
      await aim(d, s.t.id, "select", args, {
        brief: !!s.ctx.batch,
        signal: s.signal,
      });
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
      await aim(d, id, "scroll", args, { scrollTo: false, wait: false, brief: !!s.ctx.batch });
      const at =
        fa.ref == null && !fa.selector && num(args.x) != null && num(args.y) != null
          ? { x: num(args.x)!, y: num(args.y)! }
          : null;
      // The page an iframe shows scrolls on its own: what is under the point is asked there.
      const under =
        at && !frameId ? await frameUnder(id, at.x, at.y) : { frameId, x: at?.x, y: at?.y };
      const call = {
        direction: args.direction,
        to: args.to,
        dy: num(args.dy),
        dx: num(args.dx),
        ref: fa.ref,
        selector: fa.selector,
        x: under.x,
        y: under.y,
        amount: num(args.amount),
      };
      // A wheel at a point is a real wheel there (pages that listen to it, virtual lists, maps), then the pane's position is read back.
      const wheel = at ? wheelOf(args) : null;
      if (at && wheel) {
        type Pos = Record<"scroll_x" | "scroll_y", number> &
          Record<"at_top" | "at_bottom" | "at_left" | "at_right", boolean> & { moved?: boolean };
        const position = () =>
          agentCall<Pos>(id, "scroll", { x: under.x, y: under.y, dy: 0 }, under.frameId);
        const before = await withCdp(
          cdp,
          id,
          async () => {
            const p = await position().catch(() => null);
            await cdpWheel(cdp, id, at.x, at.y, wheel.dx, wheel.dy);
            await sleep(WHEEL_READ_MS, s.signal);
            return { p };
          },
          async () => null,
        );
        if (before) {
          const same = (a: Pos, b: Pos) => a.scroll_x === b.scroll_x && a.scroll_y === b.scroll_y;
          const { p: start } = before;
          let after = await position();
          delete after.moved; // of the read itself, which moves nothing
          if (start) {
            // Smooth scrolling (Linux, Windows) takes a few hundred ms: read until it has arrived. With no way to go in that
            // direction there is nothing to wait for.
            const room =
              (wheel.dy > 0 && !start.at_bottom) ||
              (wheel.dy < 0 && !start.at_top) ||
              (wheel.dx > 0 && !start.at_right) ||
              (wheel.dx < 0 && !start.at_left);
            // In a hidden tab Chrome may draw nothing of an iframe from another site, and a wheel lands only with a frame that is
            // drawn: a picture makes it draw one.
            if (room && same(after, start))
              await cdp
                .send(id, "Page.captureScreenshot", { format: "jpeg", quality: 1 })
                .catch(() => undefined);
            for (let last = start, reads = 0; reads < WHEEL_READS; reads++) {
              if (same(after, start) ? !room : same(after, last)) break;
              last = after;
              await sleep(WHEEL_READ_MS, s.signal);
              after = await position();
            }
            after.moved = !same(after, start);
          }
          return { ...after, wheel: true };
        }
      }
      return agentCall(id, "scroll", call, under.frameId);
    }),

    "browser.screenshot": tabTool(d, "browser.screenshot", {}, async (args, s) => {
      const id = s.t.id;
      const fullPage = args.full_page === true;
      // The indicator must not be in the picture, and the user must not see the page flicker for it: only the bar and the
      // cursor make way, for as long as the capture takes.
      const viewport = { w: 0, h: 0 };
      const scaleOut = { scale: 0 };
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
        const data = await withCdp(
          cdp,
          id,
          () =>
            cdpScreenshot(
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
              },
              s.signal,
            ),
          async () => {
            if (indicator.edge) await indicator.clear();
            return visibleTabScreenshot(s.t, args.highRes === true, scaleOut);
          },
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
        };
      } finally {
        if (!restored) await workspace.hide(id, false);
      }
    }),

    "browser.evaluate": tabTool(d, "browser.evaluate", {}, async (args, s) => {
      if (!(await d.allowEvaluate()))
        throw new ToolError(
          "not_allowed",
          "page scripts are turned off in Vixi for Chrome options",
        );
      const id = s.t.id;
      const expression = str(args.expression);
      if (!expression.trim()) throw new ToolError("invalid", "expression is required");
      const value = await allowDialog(
        withCdp(
          cdp,
          id,
          async () => {
            interface Evaluated {
              result: {
                type: string;
                value?: unknown;
                description?: string;
                unserializableValue?: string;
                objectId?: string;
              };
              exceptionDetails?: { text?: string; exception?: { description?: string } };
            }
            const run = async (plan: { expression: string; repl: boolean }) => {
              const r = await cdp.send<Evaluated>(id, "Runtime.evaluate", {
                // The guard runs in the same document as the script, so a navigation between the tab check and this call cannot get around it.
                expression: pageGuardPrefix() + plan.expression,
                returnByValue: !plan.repl,
                awaitPromise: true,
                userGesture: true,
                ...(plan.repl ? { replMode: true } : {}),
              });
              const { objectId } = r.result;
              if (!objectId || r.exceptionDetails) return r;
              // REPL mode waits for the script, but not for a promise it ends with, as in "(async () => { await … })()".
              return cdp
                .send<Evaluated>(id, "Runtime.callFunctionOn", {
                  objectId,
                  functionDeclaration: "(value) => value",
                  arguments: [{ objectId }],
                  returnByValue: true,
                  awaitPromise: true,
                })
                .finally(
                  () =>
                    void cdp.send(id, "Runtime.releaseObject", { objectId }).catch(() => undefined),
                );
            };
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
          // No injected-script fallback: Chrome Web Store policy forbids eval() of a string that came from the network, and
          // only the Debugger API is exempt.
          async () => needsDebugger(cdp, id, "browser.evaluate"),
        ),
      );
      return capJson(value === undefined ? null : value);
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
        const wait = async (signal: AbortSignal) => {
          await sleep(ms, signal);
          return { found: true, waited_ms: Date.now() - started };
        };
        if (args.tab == null) return wait(ctx.signal);
        return tabTool(d, "browser.wait", { restricted: true, dialogOk: true }, (_a, s) =>
          wait(s.signal),
        )(args, ctx);
      }
      return tabTool(d, "browser.wait", {}, async (a, s) => {
        const id = s.t.id;
        for (;;) {
          let ok = true;
          let detail: Record<string, unknown> = {};
          try {
            if (a.text != null) {
              // Text in a dialog or editor inside an iframe counts too.
              const found =
                (await agentCall<{ found: boolean }>(id, "check", { text: a.text })).found ||
                (
                  await agentCallAll<{ found: boolean }>(id, "check", { text: a.text }).catch(
                    () => [],
                  )
                ).some((f) => f.result.found);
              ok = ok && found;
            }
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
          const cur = await workspace.resolveTab(id);
          if (a.url_contains != null) ok = ok && tabUrl(cur).includes(str(a.url_contains));
          if (a.network_idle === true) {
            // Only an attached debugger sees requests; without one, "nothing in flight" would be a guess.
            if (!(await cdp.ensure(id))) needsDebugger(cdp, id, "network_idle");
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
              url: redactUrl(tabUrl(cur)),
              title: cur.title ?? "",
            };
          await sleep(Math.min(250, timeout - waited), s.signal);
        }
      })(args as ToolArgs, ctx);
    },
  };
  const all: Record<string, ToolFn> = {
    ...tools,
    ...devtoolsTools(d, afterAction),
  };
  Object.assign(all, extraTools(d, all));
  // browser.evaluate returns exactly what the model's own script asked for; every other result is scrubbed here.
  for (const [name, fn] of Object.entries(all))
    if (name !== "browser.evaluate")
      all[name] = async (args, ctx) => redactUrlFields(await fn(args, ctx));
  return all;
}

export { isRestrictedUrl };
