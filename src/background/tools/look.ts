// The live preview's eyes: what a tab Vixi works in looks like, answered when it changes.
//
// While somebody looks, Chrome sends every frame it draws of the tab, no larger than they can see it, and nothing while
// nothing moves. Once the tab is still, one screenshot has every pixel.
//
// Looking must not change anything: it never attaches the debugger or extends its stay, never keeps the tab in use, and
// takes no part in the order of the agent's calls. It sees what the user would, Vixi's border, cursor and bar included.
import { redactUrl } from "../../shared/redact";
import { ToolError, type ToolArgs, type ToolContext, type ToolFn } from "../dispatcher";
import { type ToolDeps, num, str } from "./common";
import { watched } from "./cursor";
import { handoffs } from "./extra";
import { blobToB64 } from "./screenshot";
import { allKnownTabs, assertScriptable, isTabsLocked, sleep } from "./tabs";

/** Between two pictures: the connection has room for the agent's answers too. */
const FRAME_MS = 40;
const QUALITY = 90;
/** How long the tab has to look the same before the picture with every pixel is worth its size. */
const STILL_MS = 600;
/** How often to see whether Vixi still has the tab, and to try again when there is no telling what it looks like. */
const CHECK_MS = 250;
const AGAIN_MS = 40;
/** Frames go on coming this long after a look: the next one is about to follow. */
const LINGER_MS = 2000;
/** No frame is wider or higher. */
const MOST_PX = 2560;
/** What one picture may weigh, in base64. */
const MAX_SIZE = 3_000_000;

async function hashOf(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(digest).subarray(0, 12)));
}

/** The picture, or if it is too large to send, one that is not. */
async function fitting(data: string): Promise<string> {
  while (data.length > MAX_SIZE) {
    const image = await createImageBitmap(
      await (await fetch(`data:image/jpeg;base64,${data}`)).blob(),
    );
    const half = new OffscreenCanvas(Math.ceil(image.width / 2), Math.ceil(image.height / 2));
    half.getContext("2d")!.drawImage(image, 0, 0, half.width, half.height);
    image.close();
    data = await blobToB64(
      await half.convertToBlob({ type: "image/jpeg", quality: QUALITY / 100 }),
    );
  }
  return data;
}

/** Whether Vixi is using the tab, the user has it, or it shows what Vixi may not read. Undefined: Vixi has let go of it. */
export function standing(
  d: Pick<ToolDeps, "workspace">,
  tab: chrome.tabs.Tab,
): "on" | "held" | "private" | undefined {
  const state = d.workspace.stateOf(tab.id!);
  if (state === null) return undefined;
  if (state === "takeover" || state === "stopped" || handoffs.has(tab.id!)) return "held";
  if (tab.incognito) return "private";
  try {
    assertScriptable(tab);
  } catch (e) {
    // An error page is nobody's secret.
    if ((e as ToolError).code !== "page_load_failed") return "private";
  }
  return "on";
}

/** The open tabs, for the server: whether Vixi is using each, or the user has taken it. */
export async function tabList({ workspace }: Pick<ToolDeps, "workspace">) {
  const windows = (await chrome.windows?.getAll().catch(() => undefined)) ?? [];
  const mine = await workspace.ownedIds();
  // Last: one that is closed meanwhile would look as if Vixi had let go of it, and the user had it.
  const tabs = await allKnownTabs(mine);
  /** Where on the screen a tab is that is the one on top in its window. */
  const boundsOf = (tab: chrome.tabs.Tab) => {
    const w = tab.active ? windows.find(({ id }) => id === tab.windowId) : undefined;
    return w && w.state !== "minimized" ? { bounds: [w.left, w.top, w.width, w.height] } : {};
  };
  return tabs.map((tab) => {
    const work = standing({ workspace }, tab);
    return {
      tabId: tab.id!,
      title: tab.title ?? "",
      url: redactUrl(tab.url ?? tab.pendingUrl ?? ""),
      active: !!tab.active,
      ...(mine.has(tab.id!) ? { agent: true } : {}),
      ...(work ? { work } : {}),
      ...boundsOf(tab),
    };
  });
}

/** The frames of one tab, as long as it shows one page and does not change hands: those from before must not be seen. */
class Cast {
  /** The newest frame, and since when the tab has looked like that. */
  frame:
    { readonly data: string; readonly hash: Promise<string>; readonly since: number } | undefined;
  /** Whether the frames that come are this cast's: Chrome may still send those of the one before. */
  isOn = false;
  isOver = false;
  ready: Promise<void> = Promise.resolve();
  /** When a picture was last sent. */
  sentAt = 0;
  /** Counts the frames that nobody may see. */
  skips = 0;
  private readonly waiting = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly url: string | undefined,
    private readonly turns: number,
    private readonly px: number,
  ) {}

  suits(url: string | undefined, turns: number, px: number): boolean {
    return !this.isOver && this.url === url && this.turns === turns && this.px === px;
  }

  take(data: string): void {
    if (!this.isOn || this.isOver || data === this.frame?.data) return;
    this.frame = { data, hash: hashOf(data), since: Date.now() };
    for (const wake of [...this.waiting]) wake();
  }

  /** The tab has changed, and this is no picture of it that may be seen. What it looks like now is still to be found out. */
  skip(): void {
    this.skips++;
    this.frame = undefined;
  }

  /** No frame of it is to be seen any more. Chrome still sends them until it is stopped. */
  end(): void {
    this.isOver = true;
    this.frame = undefined;
    for (const wake of [...this.waiting]) wake();
  }

  /** Waits for another frame, at the longest `ms`. */
  async next(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiting.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.waiting.add(wake);
    });
  }

  /** `stop` follows unless this is called again in time. */
  keep(stop: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(stop, LINGER_MS);
  }
}

export function lookTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp, workspace } = d;
  const casts = new Map<number, Cast>();

  cdp.listen((id, method, params) => {
    const cast = casts.get(id);
    if (!cast) return;
    // Another page: what is still on its way may be of the one before.
    if (method === "Page.frameNavigated" && !(params.frame as { parentId?: string }).parentId)
      cast.end();
    // The same document may show something else at another address. It need not have drawn that yet.
    if (method === "Page.navigatedWithinDocument") cast.skip();
    if (method !== "Page.screencastFrame") return;
    // For a moment, for a screenshot of the agent's, Vixi's border may be off the page.
    if (workspace.isBare(id)) cast.skip();
    else cast.take(params.data as string);
    // Without this Chrome sends no more.
    const { sessionId } = params;
    cdp.peek(id, "Page.screencastFrameAck", { sessionId }).catch(() => cast.end());
  });
  const drop = (id: number) => {
    casts.get(id)?.end();
    casts.delete(id);
  };
  cdp.onDetach(drop);

  const hasDialog = (id: number) => cdp.hasLog(id) && !!cdp.log(id).dialog;
  const stop = async (id: number) => {
    const cast = casts.get(id);
    // Under a dialog Chrome takes no commands: it is told once the dialog has gone.
    if (cast && hasDialog(id)) {
      cast.end();
      return stopLater(id, cast);
    }
    drop(id);
    await cdp.peek(id, "Page.stopScreencast", {}).catch(() => undefined);
  };
  const stopLater = (id: number, cast: Cast) =>
    cast.keep(() => void (casts.get(id) === cast && stop(id)));
  const castOf = async (tab: chrome.tabs.Tab, px: number): Promise<Cast> => {
    const id = tab.id!;
    let cast = casts.get(id);
    if (!cast?.suits(tab.url, workspace.turns, px)) {
      const mine = new Cast(tab.url, workspace.turns, px);
      cast?.end();
      casts.set(id, (cast = mine));
      mine.ready = (async () => {
        // It may still run, also from before the extension was started again.
        await cdp.peek(id, "Page.stopScreencast", {}).catch(() => undefined);
        // It has ended meanwhile, so nobody would stop what is started now.
        if (mine.isOver) throw new Error("no longer wanted");
        mine.isOn = true;
        const size = { maxWidth: px, maxHeight: MOST_PX };
        await cdp.peek(id, "Page.startScreencast", { format: "jpeg", quality: QUALITY, ...size });
      })();
    }
    stopLater(id, cast);
    await cast.ready.catch((e: unknown) => {
      cast.end();
      throw e;
    });
    return cast;
  };

  const capture = async (id: number, options: { format: string; quality?: number }) => {
    const params = { ...options, fromSurface: true, optimizeForSpeed: true };
    const isBare = workspace.isBare(id);
    const { data } = await cdp.peek<{ data: string }>(id, "Page.captureScreenshot", params);
    if (isBare || workspace.isBare(id)) throw new Error("Vixi's border was off the page");
    return data;
  };
  /** The picture with every pixel, or as many as can be sent. */
  const sharpest = async (id: number) => {
    const data = await capture(id, { format: "png" });
    if (data.length <= MAX_SIZE) return { mime: "image/png", data };
    return {
      mime: "image/jpeg",
      data: await fitting(await capture(id, { format: "jpeg", quality: 98 })),
    };
  };

  /** A picture that is not the one `seen`, if there is one within `ms`. */
  const newPicture = async (
    id: number,
    cast: Cast,
    seen: { hash: string; sharp: boolean },
    ms: number,
  ) => {
    const end = Date.now() + ms;
    for (;;) {
      const { frame } = cast;
      const hash = await frame?.hash;
      if (cast.isOver) throw new Error("another page, or another turn");
      let wait = end - Date.now();
      if (frame && hash !== seen.hash) {
        const rest = cast.sentAt + FRAME_MS - Date.now();
        if (rest <= 0) {
          cast.sentAt = Date.now();
          return { hash, sharp: false, mime: "image/jpeg", data: await fitting(frame.data) };
        }
        wait = rest;
      } else if (frame && !seen.sharp) {
        const still = frame.since + STILL_MS - Date.now();
        if (still <= 0) {
          const picture = await sharpest(id);
          // Otherwise it has moved again, and that is on its way.
          if (cast.frame === frame) return { hash: seen.hash, sharp: true, ...picture };
          continue;
        }
        wait = Math.min(wait, still);
      }
      if (wait > 0) await cast.next(wait);
      else if (frame) return undefined;
      else {
        // Chrome draws nothing by itself, as nothing moves.
        const { skips } = cast;
        const data = await capture(id, { format: "jpeg", quality: QUALITY });
        // Something has moved after all.
        if (cast.frame) continue;
        if (skips !== cast.skips) throw new Error("no telling what it looks like");
        cast.take(data);
      }
    }
  };

  return {
    /** {tab, hash?, sharp?, ms, px?} → {state: "live", hash, sharp, mime?, data?, width?, doing?} | {state: "held" | "private" | "busy"} | {state: "gone", isClosed: true} */
    "browser.look": async (args: ToolArgs, ctx: ToolContext) => {
      await workspace.load();
      const id = num(args.tab);
      if (id == null) throw new ToolError("invalid", "no tab");
      const seen = { hash: str(args.hash), sharp: args.sharp === true };
      const until = Date.now() + Math.min(num(args.ms) ?? 0, 5000);
      const px = Math.min(num(args.px) ?? MOST_PX, MOST_PX);
      const doing = () => workspace.doing(id, ctx.session);
      for (;;) {
        ctx.signal.throwIfAborted();
        // While the user drags a tab, Chrome may not say.
        const tab = await chrome.tabs.get(id).catch((e) => (isTabsLocked(e) ? undefined : null));
        const now = tab ? standing(d, tab) : undefined;
        if (now !== "on") {
          if (casts.has(id)) await stop(id);
          // One that Vixi has let go of is the user's again: the list is about to be without it.
          return tab === null ? { state: "gone", isClosed: true } : { state: now ?? "busy" };
        }
        // Under a dialog nothing moves.
        const isPaused = hasDialog(id);
        const canLook = !isPaused && cdp.isAttached(id);
        let isSame = isPaused;
        if (canLook && !workspace.isBare(id)) {
          watched(id);
          const { turns } = workspace;
          const ms = Math.min(CHECK_MS, Math.max(0, until - Date.now()));
          // It fails on a page that is just being replaced.
          const cast = await castOf(tab!, px).catch(() => undefined);
          const picture = cast && (await newPicture(id, cast, seen, ms).catch(() => null));
          // The user may have had the tab, or the page gone elsewhere, while the picture was made.
          const after = await chrome.tabs.get(id).catch(() => null);
          const isValid =
            cast?.isOver === false &&
            after !== null &&
            after.url === tab!.url &&
            standing(d, after) === "on" &&
            workspace.turns === turns &&
            !workspace.isBare(id);
          if (picture && isValid)
            return { state: "live", ...picture, width: after.width, doing: doing() };
          isSame = picture === undefined && isValid;
        }
        if (Date.now() >= until)
          return isSame && seen.hash
            ? { state: "live", ...seen, doing: doing() }
            : { state: "busy" };
        if (!canLook) await sleep(CHECK_MS, ctx.signal);
        else if (!isSame) await sleep(AGAIN_MS, ctx.signal);
      }
    },
    "browser.show": async (args: ToolArgs) => {
      const id = num(args.tab);
      if (id == null || workspace.stateOf(id) === null)
        throw new ToolError("no_tab", "no such tab");
      await workspace.focusTab(id);
      return { shown: true };
    },
  };
}
