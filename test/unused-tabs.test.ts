// Which of the tabs that agents leave behind Vixi closes, and which it only takes out of its group.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryKV } from "../src/background/store";
import { CLOSE_MS, UNGROUP_MS, Workspace } from "../src/background/workspace";

type Tab = chrome.tabs.Tab & { id: number };
let tabs: Map<number, Tab>;
let groups: { id: number; title?: string; color?: string }[];
let closed: number[];
let nextGroup: number;
/** What Chrome waits for before it answers. */
let wait: { get?: Promise<void>; remove?: Promise<void> };
let kv: ReturnType<typeof memoryKV>;
let ws: Workspace;
let isOn: boolean;

const cdp = {
  ...{ pin: () => undefined, unpin: () => undefined, detach: async () => undefined },
  ...{ ensure: async () => true, sweep: async () => undefined, listen: () => () => undefined },
};
/** As when Chrome has stopped the service worker and starts it again. */
const start = () => (ws = new Workspace(kv, cdp as never));

/** One window. The user is on a tab of their own, 1, and has a group of their own. */
beforeEach(() => {
  vi.useFakeTimers();
  [tabs, closed, nextGroup, wait, isOn] = [new Map(), [], 100, {}, true];
  groups = [{ id: 70, title: "Reading", color: "blue" }];
  const matching = (q: object) => (one: object) =>
    Object.entries(q).every(([k, v]) => (one as Record<string, unknown>)[k] === v);
  const add = (more: Partial<Tab>) => {
    const id = tabs.size + closed.length + 1;
    const tab = { id, windowId: 1, index: id, active: false, groupId: -1, ...more } as Tab;
    tabs.set(id, tab);
    return { ...tab };
  };
  add({ active: true });
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) => {
        await wait.get;
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        return { ...tabs.get(id)! };
      },
      query: async (q: object) => [...tabs.values()].filter(matching(q)),
      create: async (more: Partial<Tab>) => add(more),
      remove: async (id: number) => {
        await wait.remove;
        tabs.delete(id);
        closed.push(id);
        void ws.onTabRemoved(id); // Chrome says so before it answers
        await pass(0);
      },
      group: async ({ tabIds, groupId = nextGroup++ }: { tabIds: number[]; groupId?: number }) => {
        if (!groups.some(({ id }) => id === groupId)) groups.push({ id: groupId });
        for (const id of tabIds) {
          tabs.get(id)!.groupId = groupId;
          void ws.onTabUpdated(id, { groupId });
        }
        return groupId;
      },
      ungroup: async (ids: number | number[]) => {
        for (const id of [ids].flat()) tabs.get(id)!.groupId = -1;
      },
      sendMessage: async () => undefined,
    },
    tabGroups: {
      get: async (id: number) => groups.find((g) => g.id === id)!,
      query: async ({ windowId: _, ...q }: { windowId?: number }) => groups.filter(matching(q)),
      update: async (id: number, more: object) =>
        Object.assign(
          groups.find((g) => g.id === id)!,
          more,
        ),
    },
    windows: {
      getAll: async () => [{ id: 1, type: "normal", tabs: [...tabs.values()] }],
      getLastFocused: async () => ({ id: 1 }),
      update: async () => undefined,
    },
  });
  kv = memoryKV();
  start();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sweep = () => ws.sweep(() => isOn);
/** What an agent does when it opens a page and reads it. */
async function open(session?: string, more: { foreground?: boolean } = {}): Promise<number> {
  const url = `https://shop.example/${tabs.size + closed.length + 1}`;
  const { id } = await ws.openTab(url, { session, ...more });
  await pass(10);
  ws.leave(id!, session, true);
  await pass(10);
  return id!;
}
async function use(id: number, session?: string, isOk = true): Promise<void> {
  await ws.enter(id, { session });
  ws.leave(id, session, isOk);
  await pass(10);
}
const inGroup = () => [...tabs.values()].filter((t) => t.groupId >= 100).map((t) => t.id);

it("closes a tab that was only read and is not used for five minutes, and the last one of an agent after thirty", async () => {
  const [a1, a2, b1, a3] = [await open("a"), await open("a"), await open("b"), await open("a")];
  await pass(CLOSE_MS - 60_000);
  await use(a2, "a");
  await sweep();
  expect(closed).toEqual([]);

  await pass(60_000);
  start();
  await sweep();
  expect(closed).toEqual([a1, a3]);
  await pass(UNGROUP_MS - CLOSE_MS);
  await sweep();
  expect(closed).toEqual([a1, a3, b1]);
  await pass(CLOSE_MS);
  await sweep();
  expect(closed).toEqual([a1, a3, b1, a2]);

  start();
  await expect(ws.resolveTab(String(a3))).rejects.toMatchObject({
    code: "no_tab",
    message: expect.stringMatching(
      /^tab 5 is not there: Vixi closed it.*with chrome_open: https:\/\/shop\.example\/5$/,
    ),
  });
});

const user = { clicks: (id: number) => ws.onTabActivated(id, 1) };
it.each<[string, (id: number) => unknown]>([
  ["the agent did something there", (id) => ws.keep(id)],
  ["another agent used it", (id) => use(id, "b")],
  [
    "another agent used it, and its own again",
    async (id) => [await use(id, "b"), await use(id, "a")],
  ],
  ["the user had it in front for a moment", (id) => user.clicks(id)],
  ["it is in front", (id) => (tabs.get(id)!.active = true)],
  ["it is pinned", (id) => (tabs.get(id)!.pinned = true)],
  ["it was pinned for a moment", (id) => ws.onTabUpdated(id, { pinned: true })],
  ["it is in a group of the user's", (id) => (tabs.get(id)!.groupId = 70)],
  ["it was in no group for a moment", (id) => ws.onTabUpdated(id, { groupId: -1 })],
  ["it was in another group for a moment", (id) => ws.onTabUpdated(id, { groupId: 70 })],
  ["it was in one that is gone again", (id) => ws.onTabUpdated(id, { groupId: 71 })],
  [
    "it is in another group of that name",
    (id) => [groups.push({ id: 80, title: "Vixi" }), (tabs.get(id)!.groupId = 80)],
  ],
  ["it plays sound", (id) => (tabs.get(id)!.audible = true)],
  ["it played sound for a moment", (id) => ws.onTabUpdated(id, { audible: true })],
])("does not close a tab, now or later: %s", async (_why, happens) => {
  const [id, other, last] = [await open("a"), await open("a"), await open("a")];
  await happens(id);
  await use(last, "a");
  await pass(CLOSE_MS);
  await sweep();
  expect(closed).toEqual([other]);
  // Also when it is an ordinary tab again, and also for a worker that has just started.
  Object.assign(tabs.get(id)!, { active: false, pinned: false, audible: false, groupId: 100 });
  start();
  await sweep();
  expect(closed).toEqual([other]);
});

it("does not close a tab that was opened in front, by a page or by a server that does not say for whom", async () => {
  const front = await open("a", { foreground: true });
  tabs.get(front)!.active = false;
  const opener = await open("a");
  const popup = { ...tabs.get(opener)!, id: 50, openerTabId: opener };
  tabs.set(50, popup);
  await ws.enter(opener, { session: "a" });
  const { done } = ws.link(opener, new AbortController().signal);
  await ws.onTabCreated(popup);
  done();
  await open();
  await open();
  await open("a");
  await pass(CLOSE_MS);
  await sweep();
  expect(closed).toEqual([opener]);
});

it("does not close a tab that the user went to while it was only just being opened", async () => {
  const { get } = chrome.tabs;
  chrome.tabs.get = (async (id: number) => {
    chrome.tabs.get = get;
    user.clicks(id);
    user.clicks(1);
    return get(id);
  }) as never;
  const id = await open("a");
  const other = await open("a");
  await open("a");
  await pass(CLOSE_MS);
  await sweep();
  expect([tabs.has(id), closed]).toEqual([true, [other]]);
});

it("does not count what goes well for one agent as another's", async () => {
  const [a, b] = [await open("a"), await open("b")];
  await ws.enter(a, { session: "a" });
  await use(a, "b", false);
  ws.leave(a, "a", true);
  await pass(CLOSE_MS);
  await sweep();
  expect([tabs.has(b), closed]).toEqual([true, []]);
});

it("does not count a tab where nothing went well as the last one", async () => {
  const [id, broken] = [await open("a"), await open("b")];
  await use(broken, "a", false);
  await pass(CLOSE_MS);
  await sweep();
  expect(closed).toEqual([]);
  expect(tabs.has(id)).toBe(true);
});

it("keeps the last tab an agent opened while it works in one of the user's", async () => {
  await open("a");
  await pass(CLOSE_MS);
  await use(1, "a");
  await sweep();
  expect(closed).toEqual([]);
});

it.each<[string, (id: number, last: number) => unknown]>([
  ["a call comes for it", (id) => void ws.resolveTab(String(id)).catch(() => undefined)],
  [
    "a call without a tab comes for it",
    async (id) => {
      await ws.setCurrent(id);
      void ws.resolveTab(undefined).catch(() => undefined);
    },
  ],
  ["the user goes there", (id) => user.clicks(id)],
  ["the user pauses Vixi", () => (isOn = false)],
  ["the user closes the agent's last one", (_, last) => void ws.onTabRemoved(last)],
])("leaves a tab open while it is about to close it and %s", async (_what, happens) => {
  const [id, last] = [await open("a"), await open("a")];
  await pass(CLOSE_MS);
  let answer = () => undefined as void;
  wait.get = new Promise((r) => (answer = r));
  const sweeping = sweep();
  await pass(0);
  await happens(id, last);
  answer();
  await sweeping;
  expect(closed).toEqual([]);
});

it("tells a call that comes too late that the tab was closed, and where it was", async () => {
  const id = await open("a");
  await open("a");
  await sweep();
  await pass(CLOSE_MS);
  let remove = () => undefined as void;
  wait.remove = new Promise((r) => (remove = r));
  const sweeping = sweep();
  await pass(0);
  const call = expect(ws.resolveTab(id)).rejects.toThrow(/Vixi closed it.*chrome_open: https/);
  await pass(0);
  remove();
  await sweeping;
  await call;
  start();
  await expect(ws.resolveTab(id)).rejects.toThrow(/Vixi closed it/);
});

it.each([
  ["shop.example/basket?token=abcdefghijklmnop0123456789", /\?token=\[redacted\] \(parts of/],
  ["me:pass@shop.example/basket", /https:\/\/shop\.example\/basket \(parts of/],
  ["shop.example/basket?page=2", /\?page=2$/],
])("says so if parts of the address %s are left out, as they may be secret", async (url, says) => {
  const id = await open("a");
  tabs.get(id)!.url = `https://${url}`;
  await open("a");
  await pass(CLOSE_MS);
  await sweep();
  await expect(ws.resolveTab(id)).rejects.toThrow(says);
});

it("does not take a tab that has gone without a word for the one an agent went on to", async () => {
  await open("a");
  const read = await open("a");
  const used = await open("a");
  ws.keep(used);
  tabs.delete(read);
  tabs.delete(used);
  await pass(CLOSE_MS);
  await sweep();
  expect(closed).toEqual([]);
});

it("forgets no tab because Chrome does not answer while the user drags one", async () => {
  const id = await open("a");
  const { get } = chrome.tabs;
  chrome.tabs.get = (async () => {
    throw new Error("Tabs cannot be queried right now (user may be dragging a tab).");
  }) as never;
  start();
  await sweep();
  chrome.tabs.get = get;
  expect(ws.get(id)?.owned).toBe(true);
});

it("says that a tab may be there while Chrome does not answer, and works in it once it does", async () => {
  const id = await open("a");
  const { get } = chrome.tabs;
  chrome.tabs.get = (async () => {
    throw new Error("Tabs cannot be queried right now (user may be dragging a tab).");
  }) as never;
  start();
  const calls = [ws.resolveTab(id), ws.resolveTab(undefined), ws.enter(1)].map((call) =>
    expect(call).rejects.toMatchObject({ code: "tabs_locked" }),
  );
  await pass(60_000);
  await Promise.all(calls);
  const call = ws.resolveTab(id);
  await pass(200);
  chrome.tabs.get = get;
  await pass(200);
  expect((await call).id).toBe(id);
});

it("closes a tab for a call that was cancelled, unless the user knows it or an agent has worked there", async () => {
  const [unseen, seen, front, used] = [
    await open("a"),
    await open(),
    await open("a", { foreground: true }),
    await open("a"),
  ];
  user.clicks(seen);
  user.clicks(1);
  ws.keep(used);
  for (const id of [unseen, seen, front, used]) await ws.discard(id);
  expect(closed).toEqual([unseen]);
  const renamed = await open("a");
  groups.find(({ id }) => id === tabs.get(renamed)!.groupId)!.title = "Trip";
  await ws.discard(renamed);
  expect(closed).toEqual([unseen]);
});

it("touches no tab while Vixi is paused or disconnected", async () => {
  await open("a");
  ws.keep(await open("a"));
  isOn = false;
  await pass(UNGROUP_MS);
  await sweep();
  expect([closed, inGroup()]).toEqual([[], [2, 3]]);
  isOn = true;
  await sweep();
  expect([closed, inGroup()]).toEqual([[2], []]);
});

it.each([true, false])(
  "has another try at a tab when Chrome does not say in which group it is (it was only read: %s)",
  async (isSpare) => {
    const id = await open("a");
    if (!isSpare) ws.keep(id);
    await pass(UNGROUP_MS);
    const { get } = chrome.tabGroups;
    chrome.tabGroups.get = (async () => Promise.reject(new Error("not now"))) as never;
    await sweep();
    expect([closed, inGroup()]).toEqual([[], [id]]);
    chrome.tabGroups.get = get;
    await sweep();
    expect([closed, inGroup()]).toEqual([isSpare ? [id] : [], []]);
  },
);

it("takes a tab out of the group again after it was put back there while the user dragged a tab", async () => {
  const id = await open("a");
  ws.keep(id);
  await pass(UNGROUP_MS);
  await sweep();
  expect(inGroup()).toEqual([]);
  const { get, group } = chrome.tabs;
  const isLocked = async () => {
    throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
  };
  // For so long that the call is over, and once for longer than Vixi waits.
  Object.assign(chrome.tabs, { get: isLocked, group: isLocked });
  await use(id, "a");
  await pass(20_000);
  Object.assign(chrome.tabs, { get });
  await use(id, "a");
  await pass(1000);
  Object.assign(chrome.tabs, { group });
  await pass(1000);
  expect(inGroup()).toEqual([id]);
  await start().load();
  await pass(UNGROUP_MS);
  await sweep();
  expect([closed, inGroup()]).toEqual([[], []]);
});

it("leaves a tab in the group where the user has put it after it had left Vixi's", async () => {
  const id = await open("a");
  ws.keep(id);
  await pass(UNGROUP_MS);
  await sweep();
  tabs.get(id)!.groupId = 70;
  await use(id, "a");
  expect(tabs.get(id)!.groupId).toBe(70);
});

it("leaves the tabs of a group alone that the user has given another name", async () => {
  await open("a");
  ws.keep(await open("a"));
  groups.find(({ id }) => id === 100)!.title = "Trip";
  await pass(UNGROUP_MS);
  await sweep();
  expect([closed, inGroup()]).toEqual([[], [2, 3]]);
});

it("takes a tab out of the group that an older server has had opened", async () => {
  await open();
  await pass(UNGROUP_MS);
  await sweep();
  expect([closed, inGroup()]).toEqual([[], []]);
});

it.each([true, false])(
  "leaves a tab where the user moves it while Vixi asks for its group (it was only read: %s)",
  async (isSpare) => {
    const id = await open("a");
    if (!isSpare) ws.keep(id);
    await pass(UNGROUP_MS);
    const { get } = chrome.tabGroups;
    chrome.tabGroups.get = (async (groupId: number) => {
      const group = await get(groupId);
      tabs.get(id)!.groupId = 70;
      void ws.onTabUpdated(id, { groupId: 70 });
      return group;
    }) as never;
    await sweep();
    expect([closed, tabs.get(id)!.groupId]).toEqual([[], 70]);
    // Also when an agent uses it again later.
    await sweep();
    await use(id, "a");
    expect(tabs.get(id)!.groupId).toBe(70);
  },
);

it.each([true, false])("nor when that happens just now (it was only read: %s)", async (isSpare) => {
  const id = await open("a");
  if (!isSpare) ws.keep(id);
  await pass(UNGROUP_MS);
  const { get } = chrome.tabGroups;
  chrome.tabGroups.get = (async (groupId: number) => {
    isOn = false;
    return get(groupId);
  }) as never;
  await sweep();
  expect([isOn, closed, inGroup()]).toEqual([false, [], [id]]);
});

it("takes a tab from before a restart out of the group, also when a call works there at first", async () => {
  groups.push({ id: 100, title: "Vixi", color: "red" });
  tabs.set(2, { ...tabs.get(1)!, id: 2, groupId: 100, active: false });
  await use(2, "a");
  await sweep();
  await pass(UNGROUP_MS);
  await sweep();
  expect(inGroup()).toEqual([]);
});

it("takes the tabs from before a restart out of its group in time, once it is connected, and closes none", async () => {
  groups.push({ id: 100, title: "Vixi", color: "red" }, { id: 80, title: "Vixi", color: "blue" });
  for (const [id, groupId] of [
    [2, 100],
    [3, 100],
    [4, 70],
    [5, 80],
  ] as const)
    tabs.set(id, { ...tabs.get(1)!, id, groupId, active: false });
  const { query } = chrome.tabGroups;
  chrome.tabGroups.query = (async () => Promise.reject(new Error("not yet"))) as never;
  await sweep();
  chrome.tabGroups.query = query;
  isOn = false;
  await sweep();
  await pass(UNGROUP_MS);
  isOn = true;
  await sweep(); // from now on
  await use(3); // a call works in one of them, and later no more
  const mine = await open("a");
  await pass(UNGROUP_MS - 1000);
  await use(3);
  await use(mine, "a");
  start();
  await sweep();
  expect(inGroup()).toEqual([2, 3, mine]);
  await pass(1000);
  await sweep();
  expect(inGroup()).toEqual([3, mine]);
  await pass(CLOSE_MS);
  await sweep();
  await sweep();
  expect(inGroup()).toEqual([mine]);
  expect([tabs.get(4)!.groupId, tabs.get(5)!.groupId, closed]).toEqual([70, 80, []]);
});
