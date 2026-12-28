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
  /** One call from its start to its end. */
  const use = (session: string, id: number, isOk = true) => {
    const call = views.call();
    views.start(session, "d", id, call);
    if (isOk) views.did(session, "d", [id], call);
    views.end(call);
  };
  return { state, tab, use, views, bridge };
};

it("lists the tabs a connection works in, while Vixi is using them", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "", "on"), tab(3, "Mine", "on")];
  use("a", 1);
  use("a", 2);
  use("b", 3);
  expect(views.list("a")).toMatchObject([
    { title: "One", state: "live", kind: "tab" },
    { title: "example.com", state: "live" },
  ]);
  state.tabs = [tab(1, "One")];
  expect(views.list("a")).toEqual([]);
});

it("has nothing to show of a browser that cannot take pictures", () => {
  const { state, tab, use, views, bridge } = browser();
  bridge.canLook = () => false;
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  expect(views.list("a")).toEqual([]);
});

it("says which tab the user is looking at", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [
    tab(1, "One", "on"),
    { ...tab(2, "Two", "on"), bounds: [0, 25, 800, 600] as const },
  ];
  use("a", 1);
  use("a", 2);
  expect(views.list("a").map((view) => view.bounds)).toEqual([undefined, [0, 25, 800, 600]]);
});

it("keeps the name a tab had before the user took it", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "Shop", "on")];
  use("a", 1);
  views.list("a");
  state.tabs = [tab(1, "My bank", "held")];
  expect(views.list("a")).toMatchObject([{ title: "Shop", state: "held" }]);
  state.tabs = [tab(1, "Secret", "private")];
  expect(views.list("a")).toMatchObject([{ title: "Shop", state: "private" }]);
});

it("moves a tab to another connection only when its call has gone through", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const [slow, call] = [views.call(), views.call()];
  views.start("b", "d", 1, call);
  expect([views.list("a").length, views.list("b").length]).toEqual([1, 0]);
  views.did("b", "d", [1], call);
  expect([views.list("a").length, views.list("b").length]).toEqual([0, 1]);
  views.did("a", "d", [1], slow);
  expect([views.list("a").length, views.list("b").length]).toEqual([0, 1]);
});

it("follows a call from tab to tab, and forgets where it could not work", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on"), tab(3, "Three", "on")];
  const names = () =>
    views
      .list("a")
      .sort((x, y) => x.at - y.at)
      .map((view) => view.title);
  const call = views.call();
  for (const [id, title] of [
    [1, "One"],
    [2, "Two"],
    [1, "One"],
    [3, "Three"],
  ] as const) {
    vi.advanceTimersByTime(10);
    views.start("a", "d", id, call);
    expect(names().at(-1)).toBe(title);
  }
  views.did("a", "d", [1, 2, 1], call);
  views.end(call);
  expect(names()).toEqual(["Two", "One"]);
});

it("ends in the tab of the last step that has gone through", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const call = views.call();
  for (const id of [1, 2, 1]) {
    vi.advanceTimersByTime(10);
    views.start("a", "d", id, call);
  }
  // Back in the first one, the last step has failed.
  views.did("a", "d", [1, 2], call);
  views.end(call);
  const [one, two] = views.list("a");
  expect([one!.title, two!.title]).toEqual(["One", "Two"]);
  expect(two!.at).toBeGreaterThanOrEqual(one!.at);
  expect(one!.at).toBeGreaterThanOrEqual(call.at);
});

it("knows of every call that is under way in a tab", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  const [slow, quick] = [views.call(), views.call()];
  views.start("a", "d", 1, slow);
  views.start("a", "d", 1, quick);
  views.end(quick);
  expect(views.list("a")).toMatchObject([{ title: "One" }]);
  views.end(slow);
  expect(views.list("a")).toEqual([]);
});

it("forgets a tab of a call that ended with the connection", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  const call = views.call();
  views.start("a", "d", 1, call);
  const [before] = views.list("a");
  state.run = undefined;
  expect(views.list("a")).toEqual([before]);
  views.end(call);
  state.run = "run 1";
  expect(views.list("a")).toEqual([]);
});

it("a call that failed does not make its tab the latest again", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const { at } = views.list("a")[0]!;
  vi.advanceTimersByTime(1000);
  const failing = views.call();
  views.start("a", "d", 1, failing);
  expect(views.list("a")[0]!.at).toBe(at + 1000);
  views.end(failing);
  expect(views.list("a")[0]!.at).toBe(at);
});

it("a call that failed neither shows a tab nor keeps it from the next one", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "Mine", "held"), tab(2, "Two", "on")];
  const refused = views.call();
  views.start("a", "d", 1, refused);
  expect(views.list("a")).toEqual([]);
  views.end(refused);
  state.tabs = [tab(1, "Mine", "on"), tab(2, "Two", "on")];
  expect(views.list("a")).toEqual([]);
  use("a", 2);
  const other = views.call();
  use("a", 2, false);
  views.did("b", "d", [2], other);
  expect(views.list("b")).toMatchObject([{ title: "Two" }]);
});

it("a tab counts as used from when the call started", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  const call = views.call();
  views.start("a", "d", 1, call);
  const [first] = views.list("a");
  vi.advanceTimersByTime(5000);
  views.did("a", "d", [1], call);
  views.end(call);
  expect(views.list("a")).toEqual([first]);
});

it("knows its tabs again after the extension has slept, and none of them after Chrome was closed", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const [before] = views.list("a");
  state.run = undefined;
  expect(views.list("a")).toEqual([before]);
  state.run = "run 1";
  expect(views.list("a")).toEqual([before]);
  state.run = undefined;
  expect(views.list("a")).toEqual([before]);
  vi.advanceTimersByTime(30_000);
  expect(views.list("a")).toEqual([]);
  state.run = "run 2";
  expect(views.list("a")).toEqual([]);
});

it("shows a tab to its own connection alone, and nothing that came after it changed hands", async () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const { id } = views.list("a")[0]!;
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

it("says of a tab that it was closed only when it was, not while the extension sleeps", async () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  use("a", 1);
  const { id } = views.list("a")[0]!;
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
  const { state, tab, use, views, bridge } = browser();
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
  expect(views.list("a")).toMatchObject([{ title: "Two" }]);
  expect(views.list("b")).toMatchObject([{ title: "One" }]);
  const { length } = state.asked;
  state.run = "run 2";
  expect(await call("chrome_snapshot", {})).toMatchObject({ isError: true });
  expect(state.asked).toHaveLength(length);
});

it("gives a tab to whoever has been there last, however long ago their call began", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const batch = views.call();
  views.start("a", "d", 1, batch);
  use("b", 2);
  expect(views.list("b")).toMatchObject([{ title: "Two" }]);
  views.start("a", "d", 2, batch);
  views.did("a", "d", [1, 2], batch);
  views.end(batch);
  expect(views.list("a")).toMatchObject([{ title: "One" }, { title: "Two" }]);
  expect(views.list("b")).toEqual([]);
  // The other way round: it was there before.
  const early = views.call();
  views.start("a", "d", 1, early);
  views.start("a", "d", 2, early);
  use("b", 1);
  views.did("a", "d", [1, 2], early);
  views.end(early);
  expect(views.list("a")).toMatchObject([{ title: "Two" }]);
  expect(views.list("b")).toMatchObject([{ title: "One" }]);
});

it("knows the last tab of a batch also from an extension that does not say where it goes", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const batch = views.call();
  views.start("a", "d", 1, batch);
  views.did("a", "d", [1, 2], batch);
  views.end(batch);
  const [one, two] = views.list("a");
  expect([one!.title, two!.title]).toEqual(["One", "Two"]);
  expect(two!.at).toBeGreaterThanOrEqual(one!.at);
});

it("a call that failed does not change which of two tabs of one moment is the last", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  const batch = views.call();
  for (const id of [1, 2, 1]) views.start("a", "d", id, batch);
  views.did("a", "d", [1, 2], batch);
  views.end(batch);
  const titles = () => views.list("a").map((view) => view.title);
  expect(titles()).toEqual(["One", "Two"]);
  use("a", 1, false);
  expect(titles()).toEqual(["One", "Two"]);
});

it("does not bring back a tab that was closed when the browser goes away", () => {
  const { state, tab, use, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  use("a", 1);
  use("a", 2);
  state.tabs = [tab(2, "Two", "on")];
  expect(views.list("a")).toMatchObject([{ title: "Two" }]);
  state.run = undefined;
  expect(views.list("a")).toMatchObject([{ title: "Two" }]);
  // Nor any tab from before the browser was started again.
  [state.run, state.tabs] = ["run 2", [tab(1, "New", "on")]];
  expect(views.list("a")).toEqual([]);
  state.run = undefined;
  expect(views.list("a")).toEqual([]);
});

it("knows that a tab was closed without waiting for the browser, and only then", async () => {
  const { state, tab, use, views, bridge } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "Two", "on")];
  use("a", 1);
  const { id } = views.list("a")[0]!;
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
  bridge.isReady = () => false;
  state.answer = async () => ({ state: "busy" });
  expect(await look()).toEqual({ state: "busy" });
});
