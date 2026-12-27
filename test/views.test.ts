// Which tabs belong to which agent's preview, with a browser that comes and goes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bridge, Tab, ToolOutcome } from "../src/mcp/bridge";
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
    run: () => state.run,
    devices: () => [{ deviceId: "d", tabs: state.run ? state.tabs : [] }],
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
  return { state, tab, views: new Views(bridge) };
};

it("lists the tabs a connection works in, while Vixi is using them", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on"), tab(2, "", "on"), tab(3, "Mine", "on")];
  views.visit("a", "d", 1, true);
  views.visit("a", "d", 2, true);
  views.visit("b", "d", 3, true);
  expect(views.list("a")).toMatchObject([
    { title: "One", state: "live", kind: "tab" },
    { title: "example.com", state: "live" },
  ]);
  state.tabs = [tab(1, "One")];
  expect(views.list("a")).toEqual([]);
});

it("keeps the name a tab had before the user took it", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "Shop", "on")];
  views.visit("a", "d", 1, true);
  views.list("a");
  state.tabs = [tab(1, "My bank", "held")];
  expect(views.list("a")).toMatchObject([{ title: "Shop", state: "held" }]);
  state.tabs = [tab(1, "Secret", "private")];
  expect(views.list("a")).toMatchObject([{ title: "Shop", state: "private" }]);
});

it("moves a tab to another connection only when its call has gone through", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  views.visit("a", "d", 1, true);
  views.visit("b", "d", 1, false);
  expect([views.list("a").length, views.list("b").length]).toEqual([1, 0]);
  views.visit("b", "d", 1, true);
  expect([views.list("a").length, views.list("b").length]).toEqual([0, 1]);
});

it("knows its tabs again after the extension has slept, and none of them after Chrome was closed", () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  views.visit("a", "d", 1, true);
  const [before] = views.list("a");
  state.run = undefined;
  expect(() => views.list("a")).toThrow("away");
  state.run = "run 1";
  expect(views.list("a")).toEqual([before]);
  state.run = undefined;
  expect(() => views.list("a")).toThrow("away");
  vi.advanceTimersByTime(30_000);
  expect(views.list("a")).toEqual([]);
  state.run = "run 2";
  expect(views.list("a")).toEqual([]);
});

it("shows a tab to its own connection alone, and nothing that came after it changed hands", async () => {
  const { state, tab, views } = browser();
  state.tabs = [tab(1, "One", "on")];
  views.visit("a", "d", 1, true);
  const { id } = views.list("a")[0]!;
  state.answer = async () => ({
    state: "live",
    hash: "h",
    sharp: true,
    mime: "image/png",
    data: "x",
  });
  expect(await views.look("a", id, undefined, 100)).toEqual({
    state: "live",
    hash: "h",
    sharp: true,
    picture: { mime: "image/png", data: "x" },
  });
  const { length } = state.asked;
  expect(await views.look("b", id, undefined, 100)).toEqual({ state: "busy" });
  expect(state.asked).toHaveLength(length);
  state.answer = async () => {
    views.visit("b", "d", 1, true);
    return { state: "live", hash: "h", sharp: false, data: "x" };
  };
  expect(await views.look("a", id, undefined, 100)).toEqual({ state: "gone" });
});
