// Which tabs belong to which agent's preview, with a browser that comes and goes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bridge, Tab, ToolOutcome } from "../src/mcp/bridge";
import { chromeTools, type ToolEnv } from "../src/mcp/tools";
import { Views } from "../src/mcp/views";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const browser = () => {
  const state = {
    run: "run 1" as string | undefined,
    tabs: [] as Tab[],
    asked: [] as unknown[],
    answer: async (): Promise<unknown> => ({ state: "busy" }),
  };
  const bridge = {
    state: { kind: "listening" },
    run: () => state.run,
    waitForReturn: async () => undefined,
    waitForTabs: async () => true,
    isReady: () => true,
    canLook: () => true,
    connection: () => state,
    devices: () => [{ deviceId: "d", online: !!state.run, tabs: state.run ? state.tabs : [] }],
    tab: (_: string, id: number) =>
      state.run ? state.tabs.find(({ tabId }) => tabId === id) : undefined,
    invoke: async (_: string, tool: string, args: object): Promise<ToolOutcome> => {
      state.asked.push([tool, args]);
      return { ok: true, result: await state.answer(), truncated: false };
    },
  } as unknown as Bridge;
  const tab = (tabId: number, title: string, work?: Tab["work"]): Tab => ({
    tabId,
    title,
    url: "https://example.com/page",
    active: false,
    ...(work ? { work } : {}),
  });
  const views = new Views(bridge);
  /** One call: its steps go to tabs, one after the other, and those named at its end have gone through. */
  const start = (session: string) => {
    const call = views.call(session);
    const tabs: number[] = [];
    const go = (id: number) => views.start("d", id, call, tabs.push(id) - 1);
    const end = (...done: number[]) => {
      const steps = done.map((step) => ({ tab: tabs[step]!, step }));
      views.did("d", steps, call);
      views.end(call);
    };
    return { call, go, end };
  };
  const use = (session: string, id: number, isOk = true) => {
    const { go, end } = start(session);
    go(id);
    end(...(isOk ? [0] : []));
  };
  const list = (session: string) => views.list(session).views;
  return { state, tab, start, use, list, views, bridge };
};

it("lists the tabs a connection works in, while Vixi is using them", () => {
  const { state, tab, use, list } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "", "on"), tab(3, "Mine", "on")];
  use("a", 1);
  use("a", 2);
  use("b", 3);
  expect(list("a")).toMatchObject([
    { title: "One", state: "live", kind: "tab" },
    { title: "example.com", state: "live" },
  ]);
  state.tabs = [tab(1, "One")];
  expect(list("a")).toEqual([]);
});

it("has nothing to show of a browser that cannot take pictures", () => {
  const { state, tab, use, list, bridge } = browser();
  bridge.canLook = () => false;
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  expect(list("a")).toEqual([]);
});

it("says which tab the user is looking at", () => {
  const { state, tab, use, list } = browser();
  state.tabs = [
    tab(1, "One", "on"),
    { ...tab(2, "Two", "on"), bounds: [0, 25, 800, 600] as const },
  ];
  use("a", 1);
  use("a", 2);
  expect(list("a").map((view) => view.bounds)).toEqual([undefined, [0, 25, 800, 600]]);
});

it("keeps the name a tab had before the user took it", () => {
  const { state, tab, use, list } = browser();
  state.tabs = [tab(1, "Shop", "on")];
  use("a", 1);
  list("a");
  state.tabs = [tab(1, "My bank", "held")];
  expect(list("a")).toMatchObject([{ title: "Shop", state: "held" }]);
  state.tabs = [tab(1, "Secret", "private")];
  expect(list("a")).toMatchObject([{ title: "Shop", state: "private" }]);
});

it("moves a tab to another connection only when its call has gone through", () => {
  const { state, tab, start, use, list } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const [slow, call] = [start("a"), start("b")];
  slow.go(1);
  call.go(1);
  expect([list("a").length, list("b").length]).toEqual([1, 0]);
  call.end(0);
  expect([list("a").length, list("b").length]).toEqual([0, 1]);
  slow.end(0);
  expect([list("a").length, list("b").length]).toEqual([0, 1]);
});

it("follows a call from tab to tab, and forgets where it could not work", () => {
  const { state, tab, start, list } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on"), tab(3, "Three", "on")];
  const names = () => list("a").map((view) => view.title);
  const { go, end } = start("a");
  for (const [id, title] of [
    [1, "One"],
    [2, "Two"],
    [1, "One"],
    [3, "Three"],
  ] as const) {
    go(id);
    expect(names().at(-1)).toBe(title);
  }
  end(0, 1, 2);
  expect(names()).toEqual(["Two", "One"]);
});

it("ends in the tab of the last step that has gone through", () => {
  const { state, tab, start, use, list } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const { go, end } = start("a");
  for (const id of [1, 2, 1]) go(id);
  // Back in the first one, the last step has failed.
  end(0, 1);
  const titles = () => list("a").map((view) => view.title);
  expect(titles()).toEqual(["One", "Two"]);
  use("a", 1, false);
  expect(titles()).toEqual(["One", "Two"]);
});

it("knows of every call that is under way in a tab", () => {
  const { state, tab, list, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  const [slow, quick] = [views.call("a"), views.call("a")];
  views.start("d", 1, slow);
  views.start("d", 1, quick);
  views.end(quick);
  expect(list("a")).toMatchObject([{ title: "One" }]);
  views.end(slow);
  expect(list("a")).toEqual([]);
});

it("forgets a tab of a call that ended with the connection", () => {
  const { state, tab, list, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  const call = views.call("a");
  views.start("d", 1, call);
  const [before] = list("a");
  state.run = undefined;
  expect(list("a")).toEqual([before]);
  views.end(call);
  state.run = "run 1";
  expect(list("a")).toEqual([]);
});

it("a call that failed does not make its tab the latest again", () => {
  const { state, tab, use, list, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const { at } = list("a")[0]!;
  vi.advanceTimersByTime(1000);
  const failing = views.call("a");
  views.start("d", 1, failing);
  expect(list("a")[0]!.at).toBe(at + 1000);
  views.end(failing);
  expect(list("a")[0]!.at).toBe(at);
});

it("a call that failed neither shows a tab nor keeps it from the next one", () => {
  const { state, tab, start, use, list } = browser();
  state.tabs = [tab(1, "Mine", "held"), tab(2, "Two", "on")];
  const refused = start("a");
  refused.go(1);
  expect(list("a")).toEqual([]);
  refused.end();
  state.tabs = [tab(1, "Mine", "on"), tab(2, "Two", "on")];
  expect(list("a")).toEqual([]);
  use("a", 2);
  const other = start("b");
  other.go(2);
  use("a", 2, false);
  other.end(0);
  expect(list("b")).toMatchObject([{ title: "Two" }]);
});

it("a tab counts as used from when the call started", () => {
  const { state, tab, start, list } = browser();
  state.tabs = [tab(1, "One", "on")];
  const { go, end } = start("a");
  go(1);
  const [first] = list("a");
  vi.advanceTimersByTime(5000);
  end(0);
  expect(list("a")).toEqual([first]);
});

it("knows its tabs again after the extension has slept, and none of them after Chrome was closed", () => {
  const { state, tab, use, list } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const [before] = list("a");
  state.run = undefined;
  expect(list("a")).toEqual([before]);
  state.run = "run 1";
  expect(list("a")).toEqual([before]);
  state.run = undefined;
  expect(list("a")).toEqual([before]);
  vi.advanceTimersByTime(30_000);
  expect(list("a")).toEqual([]);
  state.run = "run 2";
  expect(list("a")).toEqual([]);
});

it("shows a tab to its own connection alone, and nothing that came after it changed hands", async () => {
  const { state, tab, use, list, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const { id } = list("a")[0]!;
  state.answer = async () => ({
    state: "live",
    hash: "h",
    sharp: true,
    mime: "image/png",
    data: "x",
  });
  expect(await views.look("a", id, { ms: 100, px: 800 })).toEqual({
    state: "live",
    hash: "h",
    sharp: true,
    picture: { mime: "image/png", data: "x" },
  });
  const { length } = state.asked;
  expect(await views.look("b", id, { ms: 100, px: 800 })).toEqual({ state: "busy" });
  expect(state.asked).toHaveLength(length);
  state.answer = async () => {
    use("b", 1);
    return { state: "live", hash: "h", sharp: false, data: "x" };
  };
  expect(await views.look("a", id, { ms: 100, px: 800 })).toEqual({ state: "busy" });
});

it("shows nothing of what another connection may be doing in its tab", async () => {
  const { state, tab, start, use, list, views } = browser();
  state.tabs = [tab(1, "Shop", "on"), tab(2, "Two", "on")];
  use("a", 1);
  const { id } = list("a")[0]!;
  state.answer = async () => ({ state: "live", hash: "h", sharp: true });
  const look = () => views.look("a", id, { ms: 100, px: 800 });
  expect(await look()).toMatchObject({ state: "live" });
  const other = start("b");
  // Also of a look that has begun before.
  state.answer = async () => {
    other.go(1);
    return { state: "live", hash: "h", sharp: true };
  };
  expect(await look()).toEqual({ state: "busy" });
  other.go(2);
  state.tabs = [tab(1, "Mail", "on"), tab(2, "Two", "on")];
  expect(await look()).toEqual({ state: "busy" });
  expect(list("a")).toMatchObject([{ title: "Shop" }]);
  // It has not been there after all.
  other.end();
  state.answer = async () => ({ state: "live", hash: "h", sharp: true });
  expect(await look()).toMatchObject({ state: "live" });
});

it("gives nobody a tab that another connection's call may have changed before it was lost", () => {
  for (const isLost of [false, true]) {
    const { state, tab, list, use, views } = browser();
    state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on"), tab(3, "Three", "on")];
    for (const id of [1, 2, 3]) use("a", id);
    const call = views.call("b");
    views.expect("d", [1, 2], call);
    views.start("d", 1, call);
    views.end(call, isLost);
    // It has never got to the second one.
    expect(list("a").map(({ title }) => title)).toEqual([
      ...(isLost ? [] : ["One"]),
      "Two",
      "Three",
    ]);
    use("a", 1);
    expect(list("a").at(-1)).toMatchObject({ title: "One" });
  }
});

it("goes from a call that failed to the next one that is there", () => {
  const { state, tab, start, list } = browser();
  state.tabs = [tab(1, "One", "on")];
  const [first, second] = [start("a"), start("b")];
  first.go(1);
  second.go(1);
  expect([list("a").length, list("b").length]).toEqual([1, 0]);
  first.end();
  expect([list("a").length, list("b").length]).toEqual([0, 1]);
  second.end();
  expect(list("b")).toEqual([]);
});

it("says of a tab that it was closed only when it was, not while the extension sleeps", async () => {
  const { state, tab, use, list, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const { id } = list("a")[0]!;
  const look = () => views.look("a", id, { ms: 100, px: 800 });
  state.answer = async () => ((state.run = undefined), { state: "busy" });
  expect(await look()).toEqual({ state: "busy" });
  state.run = "run 1";
  expect(await look()).toEqual({ state: "busy" });
  state.run = "run 1";
  state.answer = async () => ((state.run = "run 2"), { state: "busy" });
  expect(await look()).toEqual({ state: "gone" });
});

it("a step that failed takes no tab, and a new browser's tabs are not the old one's", async () => {
  const { state, tab, use, list, views, bridge } = browser();
  const env = { bridge, views, store: { read: () => ({}) } } as unknown as ToolEnv;
  const tools = chromeTools(env);
  const call = (name: string, args: object) =>
    tools.find((t) => t.name === name)!.run({ ...args }, undefined, "b");
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  use("a", 1);
  use("a", 2);
  const results = [{ ok: true }, { ok: false, error: { code: "user_took_over" } }];
  state.answer = async () => ({ ok: false, results });
  const steps = [{ tool: "snapshot" }, { tool: "snapshot", args: { tab: "2" } }];
  await call("chrome_batch", { tab: "1", steps });
  expect(list("a")).toMatchObject([{ title: "Two" }]);
  expect(list("b")).toMatchObject([{ title: "One" }]);
  const { length } = state.asked;
  state.run = "run 2";
  expect(await call("chrome_snapshot", {})).toMatchObject({ isError: true });
  expect(state.asked).toHaveLength(length);
});

it("gives a tab to whoever has been there last, however long ago their call began", () => {
  const { state, tab, start, use, list } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const titles = (session: string) => list(session).map((view) => view.title);
  const batch = start("a");
  batch.go(1);
  use("b", 2);
  expect(titles("b")).toEqual(["Two"]);
  batch.go(2);
  batch.end(0, 1);
  expect([titles("a"), titles("b")]).toEqual([["One", "Two"], []]);
  // The other way round: it was there before.
  const early = start("a");
  early.go(1);
  early.go(2);
  use("b", 1);
  early.end(0, 1);
  expect([titles("a"), titles("b")]).toEqual([["Two"], ["One"]]);
  // It has been there before and after, and only what went through counts.
  for (const [done, a, b] of [
    [[0], ["Two"], ["One"]],
    [[0, 2], ["Two", "One"], []],
  ] as const) {
    const again = start("a");
    again.go(1);
    use("b", 1);
    again.go(2);
    again.go(1);
    again.end(...done);
    expect([titles("a"), titles("b")]).toEqual([a, b]);
  }
});

it("a step in the tab of the one before counts too", () => {
  const { state, tab, start, use, list } = browser();
  state.tabs = [tab(1, "One", "on")];
  const { go, end } = start("a");
  go(1);
  use("b", 1);
  go(1);
  end(0, 1);
  expect([list("a").length, list("b").length]).toEqual([1, 0]);
});

it("knows the last tab of a batch also from an extension that does not say where it goes", () => {
  const { state, tab, list, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const batch = views.call("a");
  views.start("d", 1, batch);
  const steps = [1, 2].map((tab, step) => ({ tab, step }));
  views.did("d", steps, batch);
  views.end(batch);
  expect(list("a").map((view) => view.title)).toEqual(["One", "Two"]);
});

it("does not bring back a tab that was closed when the browser goes away", () => {
  const { state, tab, use, list } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  use("a", 1);
  use("a", 2);
  state.tabs = [tab(2, "Two", "on")];
  expect(list("a")).toMatchObject([{ title: "Two" }]);
  state.run = undefined;
  expect(list("a")).toMatchObject([{ title: "Two" }]);
  // Nor any tab from before the browser was started again.
  [state.run, state.tabs] = ["run 2", [tab(1, "New", "on")]];
  expect(list("a")).toEqual([]);
  state.run = undefined;
  expect(list("a")).toEqual([]);
});

it("shows nothing of a tab that was never seen when the browser goes away", () => {
  const { state, tab, start, list } = browser();
  state.tabs = [tab(1, "Mine", "held")];
  const { go, end } = start("a");
  go(1);
  expect(list("a")).toEqual([]);
  state.run = undefined;
  expect(list("a")).toEqual([]);
  end();
});

it("says which tabs were closed, and which are only somebody else's now", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on"), tab(3, "Three", "on")];
  for (const id of [1, 2, 3]) use("a", id);
  const [one, two] = views.list("a").views.map(({ id }) => id);
  // The first is closed, the second the user's again, and the third another connection's.
  state.tabs = [tab(2, "Two"), tab(3, "Three", "on")];
  use("b", 3);
  expect(views.list("a")).toEqual({ views: [], closed: [one] });
  state.run = undefined;
  expect(views.list("a").closed).toEqual([]);
  state.run = "run 2";
  expect(views.list("a").closed).toEqual([one, two]);
});

it("does not call a tab closed that the user had first, also when nobody has asked meanwhile", async () => {
  for (const work of ["on", "held", "private", undefined] as const) {
    const { state, tab, use, views, bridge } = browser();
    state.tabs = [tab(1, "One", "on")];
    use("a", 1);
    const [{ id } = { id: "" }] = views.list("a").views;
    const isGone = work === "on" || !work;
    state.tabs = [tab(1, "One", work)];
    bridge.onTabs!("d");
    // Vixi lets go of a tab just before that is closed.
    state.tabs = [tab(1, "One")];
    bridge.onTabs!("d");
    // Whoever is told first: a look, by the browser or by the list that it has sent, or the next question for the list.
    const look = () => views.look("a", id, { ms: 100, px: 800 });
    state.answer = async () => ({ state: "gone", isClosed: true });
    expect(await look()).toEqual({ state: isGone ? "gone" : "busy" });
    state.tabs = [];
    bridge.onTabs!("d");
    expect(await look()).toEqual({ state: isGone ? "gone" : "busy" });
    expect(views.list("a")).toEqual({ views: [], closed: isGone ? [id] : [] });
  }
});

it("knows that a tab was closed without waiting for the browser, and only then", async () => {
  const { state, tab, use, list, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  use("a", 1);
  const { id } = list("a")[0]!;
  const look = () => views.look("a", id, { ms: 100, px: 800 });
  // The extension of 1.5.0 says the same of a tab that it has let go of.
  state.answer = async () => ({ state: "gone" });
  expect(await look()).toEqual({ state: "busy" });
  state.answer = async () => ({ state: "gone", isClosed: true });
  expect(await look()).toEqual({ state: "gone" });
  const { length } = state.asked;
  state.tabs = [tab(2, "Two", "on")];
  expect(await look()).toEqual({ state: "gone" });
  expect(state.asked).toHaveLength(length);
});
