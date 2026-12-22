// Tab groups: how Vixi puts the tabs it opens into its own group.
import { ToolError } from "../dispatcher";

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
