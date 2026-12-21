// Window and tab management: new / close / focus / resize windows, move / pin / mute / duplicate / group tabs.
import { ToolError, type ToolFn } from "../hnp";
import { type ToolDeps, leaveBlocked, num, str, tabTool } from "./common";
import { normalizeUrl } from "./url";
import { getTab, navigateAndWait, parseTabId, tabUrl } from "./tabs";

/** Put tabs (one window) into the tab group titled `title` (made when the window has none), like the Vixi group. Returns the group id. */
export async function joinGroup(ids: number[], title: string, color?: string): Promise<number> {
  if (!chrome.tabs.group) throw new ToolError("not_allowed", "this browser has no tab groups");
  const first = await chrome.tabs.get(ids[0]!);
  const existing = await chrome.tabGroups.query({ windowId: first.windowId, title });
  const gid = existing[0]?.id;
  const tabIds = ids as [number, ...number[]];
  const g: number = await (gid != null
    ? chrome.tabs.group({ tabIds, groupId: gid })
    : // Without a window, Chrome makes the group in the last focused one and moves the tabs into the user's view.
      chrome.tabs.group({ tabIds, createProperties: { windowId: first.windowId } }));
  if (gid == null || color)
    await chrome.tabGroups.update(g, {
      title,
      ...(color ? { color: color as `${chrome.tabGroups.Color}` } : {}),
    });
  return g;
}

const win = (w: chrome.windows.Window) => ({
  window: String(w.id),
  focused: !!w.focused,
  state: w.state ?? "normal",
  type: w.type ?? "normal",
  incognito: !!w.incognito,
  left: w.left,
  top: w.top,
  width: w.width,
  height: w.height,
  tabs: w.tabs?.length,
});

/** `tabs` of tab_action group / ungroup: more tab ids to include (numbers or numeric strings). */
export function moreTabs(v: unknown, first: number): number[] {
  if (!Array.isArray(v)) return [];
  const ids = v.map(parseTabId).filter((n): n is number => n != null && n !== first);
  return [...new Set(ids)].slice(0, 50);
}

export function manageTools(d: ToolDeps): Record<string, ToolFn> {
  const { agentTabs, session } = d;

  return {
    "browser.window": async (args, ctx) => {
      const action = str(args.action) || "list";
      if (action === "list") {
        const all = await chrome.windows.getAll({ populate: true });
        return { windows: all.map(win) };
      }
      if (action === "new") {
        const url = args.url != null && args.url !== "" ? normalizeUrl(args.url) : undefined;
        const state = ["normal", "minimized", "maximized", "fullscreen"].includes(str(args.state))
          ? (str(args.state) as chrome.windows.WindowState)
          : undefined;
        const bounds = {
          ...(num(args.left) != null ? { left: num(args.left) } : {}),
          ...(num(args.top) != null ? { top: num(args.top) } : {}),
          ...(num(args.width) != null ? { width: num(args.width) } : {}),
          ...(num(args.height) != null ? { height: num(args.height) } : {}),
        };
        let created: chrome.windows.Window | undefined;
        try {
          created = await chrome.windows.create({
            ...(url ? { url } : {}),
            ...(args.incognito === true ? { incognito: true } : {}),
            focused: false,
            ...(state && !Object.keys(bounds).length ? { state } : {}),
            ...bounds,
          });
        } catch (e) {
          throw new ToolError(
            args.incognito === true ? "not_allowed" : "invalid",
            args.incognito === true
              ? `could not open an incognito window: ${(e as Error).message}. The user must turn on "Allow in Incognito" for Vixi AI in chrome://extensions.`
              : `could not open a window: ${(e as Error).message}`,
          );
        }
        const first = created?.tabs?.[0];
        if (first?.id != null) {
          await agentTabs.add(first.id);
          await session
            .enter(first.id, "browser.window", { opened: true, focus: false })
            .catch(() => undefined);
          if (url) await navigateAndWait(async () => first.id!, { signal: ctx.signal });
        }
        const t = first?.id != null ? await getTab(first.id).catch(() => null) : null;
        if (first?.id != null) await leaveBlocked(d, t, first.id, true); // a redirect onto a blocked address: the new window's tab is closed
        return {
          ...(created ? win(created) : {}),
          tab: first?.id != null ? String(first.id) : null,
          url: t ? tabUrl(t) : (url ?? ""),
          title: t?.title ?? "",
        };
      }
      // The window may be named by its id, or by a tab in it (resize_window: "make this tab's window 1280 x 800").
      let wid = parseTabId(args.window);
      if (wid == null && args.tab != null && args.tab !== "")
        wid = (await getTab(args.tab)).windowId;
      if (wid == null)
        throw new ToolError(
          "invalid",
          "window is required: a window id (see chrome_tabs or action=list) or a tab in it",
        );
      const w = await chrome.windows.get(wid, { populate: true }).catch(() => null);
      if (!w) throw new ToolError("no_tab", `no window ${wid}`);
      if (action === "close") {
        const mine = await agentTabs.ids();
        if (!(w.tabs ?? []).every((t) => t.id != null && mine.has(t.id))) {
          throw new ToolError(
            "not_allowed",
            "That window holds tabs Vixi did not open, so Vixi will not close it. Close the tabs you opened (chrome_close) or ask the user to close the window.",
          );
        }
        await chrome.windows.remove(wid);
        return { closed: true };
      }
      if (action === "focus" || action === "state" || action === "move" || action === "resize") {
        const upd: chrome.windows.UpdateInfo = {};
        if (action === "focus") upd.focused = true;
        const state = str(args.state);
        if (action === "state") {
          if (!["normal", "minimized", "maximized", "fullscreen"].includes(state))
            throw new ToolError(
              "invalid",
              "state must be normal, minimized, maximized or fullscreen",
            );
          upd.state = state as chrome.windows.WindowState;
        }
        if (action === "move" || action === "resize") {
          if (w.state && w.state !== "normal") upd.state = "normal";
          for (const k of ["left", "top", "width", "height"] as const)
            if (num(args[k]) != null) upd[k] = Math.round(num(args[k])!);
          if (!Object.keys(upd).some((k) => ["left", "top", "width", "height"].includes(k)))
            throw new ToolError("invalid", "pass left, top, width or height");
        }
        const out = await chrome.windows.update(wid, upd);
        return win(out);
      }
      throw new ToolError(
        "invalid",
        "action must be list, new, close, focus, state, move or resize",
      );
    },

    "browser.tab_action": tabTool(
      d,
      "browser.tab_action",
      { restricted: true, noAdopt: true, noActivity: true, dialogOk: true },
      async (args, s) => {
        const id = s.t.id;
        const action = str(args.action);
        switch (action) {
          case "pin":
          case "unpin":
            await chrome.tabs.update(id, { pinned: action === "pin" });
            return { tab: String(id), pinned: action === "pin" };
          case "mute":
          case "unmute":
            await chrome.tabs.update(id, { muted: action === "mute" });
            return { tab: String(id), muted: action === "mute" };
          case "move": {
            const wid = parseTabId(args.window);
            const index = num(args.index);
            if (index == null && wid == null)
              throw new ToolError("invalid", "pass index and/or window");
            const t = await chrome.tabs.move(id, {
              index: index ?? -1,
              ...(wid != null ? { windowId: wid } : {}),
            });
            const r = Array.isArray(t) ? t[0]! : t;
            return { tab: String(id), window: String(r.windowId), index: r.index };
          }
          case "duplicate": {
            const dup = await chrome.tabs.duplicate(id);
            if (dup?.id != null) {
              await agentTabs.add(dup.id);
              await session
                .enter(dup.id, "browser.tab_action", { opened: true, focus: false })
                .catch(() => undefined);
            }
            return { tab: dup?.id != null ? String(dup.id) : null, url: dup ? tabUrl(dup) : "" };
          }
          case "group": {
            const name = str(args.title) || str(args.name) || "Group";
            const ids = [id, ...moreTabs(args.tabs, id)];
            const color = str(args.color);
            const gid = await joinGroup(ids, name, color || undefined);
            const g = await chrome.tabGroups.get(gid).catch(() => null);
            return {
              tab: String(id),
              tabs: ids.map(String),
              group: name,
              color: g?.color ?? (color || "grey"),
            };
          }
          case "ungroup": {
            if (!chrome.tabs.ungroup)
              throw new ToolError("not_allowed", "this browser has no tab groups");
            const ids = [id, ...moreTabs(args.tabs, id)];
            await chrome.tabs.ungroup(ids as [number, ...number[]]);
            return { tab: String(id), tabs: ids.map(String), group: null };
          }
          default:
            throw new ToolError(
              "invalid",
              "action must be pin, unpin, mute, unmute, move, duplicate, group or ungroup",
            );
        }
      },
    ),
  };
}
