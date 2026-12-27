// The live preview's eyes: what a tab Vixi works in looks like, answered when it changes.
//
// While somebody looks, Chrome sends every frame it draws of the tab, no larger than they can see it, and nothing while
// nothing moves. Once the tab is still, one screenshot has every pixel.
//
// Looking must not change anything: it never attaches the debugger or extends its stay, never keeps the tab in use, and
// takes no part in the order of the agent's calls. It sees what the user would, Vixi's border, cursor and bar included.
import { ToolError, type ToolArgs, type ToolContext, type ToolFn } from "../dispatcher";
import { type ToolDeps, num, str } from "./common";
import { watched } from "./cursor";
import { handoffs } from "./extra";
import { assertScriptable, sleep } from "./tabs";

/** Between two pictures: the connection has room for the agent's answers too. */
const FRAME_MS = 40;
/** The second and third are for a tab whose pictures are too large to send. */
const QUALITY = [90, 60, 30] as const;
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

/** The frames of one tab, as long as it shows one page and does not change hands: those from before must not be seen. */
class Cast {
  /** The newest frame, and since when the tab has looked like that. */
  frame:
    { readonly data: string; readonly hash: Promise<string>; readonly since: number } | undefined;
  /** The ones before are the last cast's. */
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
  /** How often the pictures of a tab have been too large. */
  const heavy = new Map<number, number>();

  cdp.listen((id, method, params) => {
    const cast = casts.get(id);
    if (!cast) return;
    // Another page: what is still on its way may be of the one before.
    if (method === "Page.frameNavigated" && !(params.frame as { parentId?: string }).parentId) {
      cast.end();
      heavy.delete(id);
    }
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
  cdp.onDetach((id) => {
    drop(id);
    heavy.delete(id);
  });

  const stop = async (id: number) => {
    drop(id);
    await cdp.peek(id, "Page.stopScreencast", {}).catch(() => undefined);
  };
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
        // Nobody would stop it.
        if (mine.isOver) throw new Error("no longer wanted");
        mine.isOn = true;
        const params = { format: "jpeg", quality: qualityOf(id) };
        const size = { maxWidth: px, maxHeight: MOST_PX };
        await cdp.peek(id, "Page.startScreencast", { ...params, ...size });
      })();
    }
    cast.keep(() => void (casts.get(id) === cast && stop(id)));
    await cast.ready.catch((e: unknown) => {
      cast.end();
      throw e;
    });
    return cast;
  };

  const qualityOf = (id: number) => QUALITY[Math.min(heavy.get(id) ?? 0, QUALITY.length - 1)]!;
  const capture = async (id: number, options: { format: string; quality?: number }) => {
    const params = { ...options, fromSurface: true, optimizeForSpeed: true };
    return (await cdp.peek<{ data: string }>(id, "Page.captureScreenshot", params)).data;
  };
  /** The picture with every pixel. Without `data` it is too large, and the one that is out has to do. */
  const sharpest = async (id: number, hash: string) => {
    let mime = "image/png";
    let data = await capture(id, { format: "png" });
    if (data.length > MAX_SIZE)
      [mime, data] = ["image/jpeg", await capture(id, { format: "jpeg", quality: 98 })];
    return { hash, sharp: true, ...(data.length > MAX_SIZE ? {} : { mime, data }) };
  };

  /** A picture that is not the one `seen`, if there is one within `ms`. */
  const next = async (
    id: number,
    cast: Cast,
    seen: { hash: string; sharp: boolean },
    ms: number,
  ) => {
    const end = Date.now() + ms;
    for (;;) {
      const { frame } = cast;
      if (frame && frame.data.length > MAX_SIZE) {
        heavy.set(id, (heavy.get(id) ?? 0) + 1);
        cast.end();
        throw new Error("too large to send");
      }
      const hash = await frame?.hash;
      if (cast.isOver) throw new Error("another page, or another turn");
      let wait = end - Date.now();
      if (frame && hash !== seen.hash) {
        const rest = cast.sentAt + FRAME_MS - Date.now();
        if (rest <= 0) {
          cast.sentAt = Date.now();
          return { hash, sharp: false, mime: "image/jpeg", data: frame.data };
        }
        wait = rest;
      } else if (frame && !seen.sharp) {
        const still = frame.since + STILL_MS - Date.now();
        if (still <= 0) {
          const picture = await sharpest(id, seen.hash);
          // Otherwise it has moved again, and that is on its way.
          if (cast.frame === frame) return picture;
          continue;
        }
        wait = Math.min(wait, still);
      }
      if (wait > 0) await cast.next(wait);
      else if (frame) return undefined;
      else {
        // Chrome draws nothing by itself, as nothing moves.
        const { skips } = cast;
        const data = await capture(id, { format: "jpeg", quality: qualityOf(id) });
        // Unless something has moved after all, or Vixi's border was off the page.
        if (!cast.frame && skips === cast.skips && !workspace.isBare(id)) cast.take(data);
        else if (!cast.frame) return undefined;
      }
    }
  };

  return {
    /** {tab, hash?, sharp?, ms, px?} → {state: "live", hash, sharp, mime?, data?, width?} | {state: "held" | "private" | "gone" | "busy"} */
    "browser.look": async (args: ToolArgs, ctx: ToolContext) => {
      await workspace.load();
      const id = num(args.tab);
      if (id == null) throw new ToolError("invalid", "no tab");
      const seen = { hash: str(args.hash), sharp: args.sharp === true };
      const until = Date.now() + Math.min(num(args.ms) ?? 0, 5000);
      const px = Math.min(num(args.px) ?? MOST_PX, MOST_PX);
      for (;;) {
        ctx.signal.throwIfAborted();
        const tab = await chrome.tabs.get(id).catch(() => null);
        const now = tab ? standing(d, tab) : undefined;
        if (now !== "on") {
          if (casts.has(id)) await stop(id);
          return { state: now ?? "gone" };
        }
        // Under a dialog nothing moves, and Chrome takes no pictures.
        const isPaused = cdp.hasLog(id) && !!cdp.log(id).dialog;
        let isSame = isPaused;
        if (!isPaused && !workspace.isBare(id) && cdp.isAttached(id)) {
          watched(id);
          const { turns } = workspace;
          const ms = Math.min(CHECK_MS, Math.max(0, until - Date.now()));
          // It fails on a page that is just being replaced.
          const cast = await castOf(tab!, px).catch(() => undefined);
          const picture = cast && (await next(id, cast, seen, ms).catch(() => null));
          // The user may have had the tab, or the page gone elsewhere, while the picture was made.
          const after = await chrome.tabs.get(id).catch(() => null);
          const isValid =
            cast?.isOver === false &&
            after !== null &&
            after.url === tab!.url &&
            standing(d, after) === "on" &&
            workspace.turns === turns &&
            !workspace.isBare(id);
          if (picture && isValid) return { state: "live", ...picture, width: after.width };
          isSame = picture === undefined && isValid;
        }
        if (Date.now() >= until)
          return isSame && seen.hash ? { state: "live", ...seen } : { state: "busy" };
        if (isPaused || !isSame) await sleep(isPaused ? CHECK_MS : AGAIN_MS, ctx.signal);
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
