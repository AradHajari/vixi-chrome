// The live preview's eyes: what a tab Vixi works in looks like, answered when it changes.
//
// Looking must not change anything: it never attaches the debugger or extends its stay, never keeps the tab in use, and
// takes no part in the order of the agent's calls. It sees what the user would, Vixi's border, cursor and bar included.
import { ToolError, type ToolArgs, type ToolContext, type ToolFn } from "../dispatcher";
import { type ToolDeps, num, str } from "./common";
import { watched } from "./cursor";
import { handoffs } from "./extra";
import { assertScriptable, sleep } from "./tabs";

/** Between two captures: while something moves, while the picture with every pixel is due, and once that is out. */
const MOVING_MS = 40;
const SETTLING_MS = 150;
const RESTING_MS = 250;
/** How long the tab has to look the same before the picture with every pixel is worth its size. */
const STILL_MS = 600;
/** What one picture may weigh, in base64. */
const MAX_SIZE = 3_000_000;

/** What a tab looked like last, and since when. */
const last = new Map<number, { hash: string; since: number }>();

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

export function lookTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp, workspace } = d;
  const capture = async (id: number, format: "jpeg" | "png", quality?: number) => {
    const { data } = await cdp.peek<{ data: string }>(id, "Page.captureScreenshot", {
      format,
      ...(quality ? { quality } : {}),
      fromSurface: true,
      optimizeForSpeed: true,
    });
    return data;
  };

  /** The picture with every pixel, if the tab looks the same before and after it. */
  const sharpest = async (id: number, hash: string) => {
    let data = await capture(id, "png");
    let mime = "image/png";
    if (data.length > MAX_SIZE) [data, mime] = [await capture(id, "jpeg", 98), "image/jpeg"];
    if ((await hashOf(await capture(id, "jpeg", 90))) !== hash) return undefined;
    // Too large even so: the one that is out has to do.
    return { hash, sharp: true, ...(data.length > MAX_SIZE ? {} : { mime, data }) };
  };

  /** A picture of the tab that is not the one `seen`, if there is one now. */
  const next = async (id: number, seen: { hash: string; sharp: boolean }) => {
    const data = await capture(id, "jpeg", 90);
    const hash = await hashOf(data);
    const before = last.get(id);
    const since = before?.hash === hash ? before.since : Date.now();
    last.set(id, { hash, since });
    if (hash !== seen.hash) {
      let small = data;
      for (const quality of [70, 40])
        if (small.length > MAX_SIZE) small = await capture(id, "jpeg", quality);
      return {
        hash,
        sharp: false,
        ...(small.length > MAX_SIZE ? {} : { mime: "image/jpeg", data: small }),
      };
    }
    return seen.sharp || Date.now() - since < STILL_MS ? undefined : sharpest(id, hash);
  };

  return {
    /** {tab, hash?, sharp?, ms} → {state: "live", hash, sharp, mime?, data?, width?} | {state: "held" | "private" | "gone" | "busy"} */
    "browser.look": async (args: ToolArgs, ctx: ToolContext) => {
      await workspace.load();
      const id = num(args.tab);
      if (id == null) throw new ToolError("invalid", "no tab");
      const seen = { hash: str(args.hash), sharp: args.sharp === true };
      const until = Date.now() + Math.min(num(args.ms) ?? 0, 5000);
      for (;;) {
        ctx.signal.throwIfAborted();
        const tab = await chrome.tabs.get(id).catch(() => null);
        const now = tab ? standing(d, tab) : undefined;
        if (now !== "on") {
          if (!now) last.delete(id);
          return { state: now ?? "gone" };
        }
        // Under a dialog nothing moves, and Chrome takes no pictures.
        let isSame = cdp.hasLog(id) && !!cdp.log(id).dialog;
        if (!isSame && !workspace.isBare(id) && cdp.isAttached(id)) {
          watched(id);
          const { turns } = workspace;
          // It fails on a page that is just being replaced.
          const picture = await next(id, seen).catch(() => null);
          // The user may have had the tab, or the page gone elsewhere, while the picture was made.
          const after = await chrome.tabs.get(id).catch(() => null);
          const isValid =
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
        const pause =
          !isSame || workspace.isBusy(id) ? MOVING_MS : seen.sharp ? RESTING_MS : SETTLING_MS;
        await sleep(pause, ctx.signal);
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
