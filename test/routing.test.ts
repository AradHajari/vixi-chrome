// Which browser and which tab a call goes to, with the real bridge, while browsers come, go and are started again.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bridge, START_MS, TABS_MS } from "../src/mcp/bridge";
import { chromeTools } from "../src/mcp/tools";
import { Views } from "../src/mcp/views";

const NEVER = new AbortController().signal;

type Listed = { tab: number; title?: string; agent?: boolean; work?: string };

function world(defaultDeviceId = "a") {
  const calls: string[] = [];
  const devices = ["a", "b"].map((deviceId) => ({
    deviceId,
    label: deviceId,
    browser: "chrome",
    pairedAt: "",
  }));
  const store = { read: () => ({ devices, defaultDeviceId }), update: () => undefined };
  const bridge = new Bridge({ port: 1, store, codes: {}, distPath: "/x" } as never);
  bridge.state = { kind: "listening", port: 1 };
  (bridge as unknown as { startedAt: number }).startedAt = Date.now();
  /** What the next call is answered with, once that is there. */
  let answer: (tool: string) => Promise<object> = async () => ({});

  const connect = (deviceId: string) => {
    const on: Record<string, (...args: unknown[]) => void> = {};
    const receive = (message: object) => on.message!(Buffer.from(JSON.stringify(message)), false);
    const ws = {
      readyState: 1,
      on: (name: string, listener: (...args: unknown[]) => void) => (on[name] = listener),
      close: () => undefined,
      send: (frame: string) => {
        const { id, method, params } = JSON.parse(frame);
        if (method !== "tool.invoke") return;
        const { tab } = params.args;
        calls.push([deviceId, params.tool.slice(8), tab].join(" ").trim());
        const { steps = [] } = params.args;
        for (const step of steps)
          calls.push(`  ${step.tool.slice(8)} ${JSON.stringify(step.args.tab) ?? ""}`.trimEnd());
        void answer(params.tool).then((result) =>
          receive({ id, result: { ok: !("error" in result), result } }),
        );
      },
    };
    (bridge as unknown as { admit(ws: object, deviceId: string): void }).admit(ws, deviceId);
    const tools = ["browser.look"];
    receive({ id: 1, method: "node.register", params: { tools } });
    return {
      /** It says which tabs it has. */
      say: (run: string, ...tabs: Listed[]) =>
        receive({
          method: "tabs.update",
          params: {
            run,
            tabs: tabs.map(({ tab, title = "", agent, work }) => ({
              tabId: tab,
              title,
              url: `https://${deviceId}.test/`,
              active: false,
              ...(agent ? { agent } : {}),
              ...(work ? { work } : {}),
            })),
          },
        }),
      leave: () => on.close!(),
    };
  };

  const views = new Views(bridge);
  const tools = chromeTools({ bridge, store, codes: {}, distPath: "/x", views } as never);
  const start = (name: string, args: object = {}, session = "s", signal = NEVER) => {
    calls.length = 0;
    return tools
      .find((tool) => tool.name === `chrome_${name}`)!
      .run(args as never, signal, session)
      .then(({ content }) => (calls.length ? calls.join() : (content[0] as { text: string }).text));
  };
  /** The same, with the time it takes gone by. */
  const run = async (name: string, args: object = {}, session = "s") => {
    const done = start(name, args, session);
    await vi.advanceTimersByTimeAsync(START_MS + TABS_MS);
    return done;
  };
  const open = async (deviceId: string, tab: number, session = "s") => {
    answer = async () => ({ tab: String(tab) });
    await run("open", { url: "https://x.test", deviceId }, session);
    answer = async () => ({});
  };
  const answers = (next: typeof answer) => (answer = next);
  return { calls, connect, start, run, open, answers, views };
}

beforeEach(() => {
  vi.useFakeTimers();
  // The real one goes by the real clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const late = new AbortController();
    setTimeout(() => late.abort(), ms);
    return late.signal;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("does not take another browser's tab for one of a browser that is started again meanwhile", async () => {
  for (const args of [{ tab: 7 }, {}]) {
    const { connect, start, open, run } = world();
    connect("a").say("a1", { tab: 7, title: "Bank" });
    connect("b").say("b1", { tab: 7 });
    await open("b", 7);
    expect(await run("snapshot", args)).toBe("b snapshot 7");
    // It is about to say which tabs it has now.
    const again = connect("b");
    const asked = start("snapshot", args);
    await vi.advanceTimersByTimeAsync(100);
    again.say("b2", { tab: 8 });
    await vi.advanceTimersByTimeAsync(100);
    expect(await asked).toMatch(/^no_tab: b has been started again/);
  }
});

it("does not go by a number from an earlier run until the browser's list has been read", async () => {
  const { connect, open, run } = world();
  connect("a").say("a1", { tab: 7 });
  connect("b").say("b1", { tab: 7 });
  await open("b", 7);
  connect("b").say("b2", { tab: 7 });
  const again = /^no_tab: b has been started again.*\(deviceId b\)/;
  // Also not the second of two calls that were sent together, in another browser with that number.
  expect(await run("close", { tab: 7 })).toMatch(again);
  expect(await run("close", { tab: 7 })).toMatch(again);
  expect(await run("snapshot", { tab: 7, deviceId: "b" })).toMatch(again);
  // The default browser's list says nothing about it.
  await run("tabs");
  expect(await run("snapshot", { tab: 7 })).toMatch(again);
  await run("tabs", { deviceId: "b" });
  expect(await run("snapshot", { tab: 7, deviceId: "b" })).toBe("b snapshot 7");

  await open("b", 8);
  connect("b").say("b3", { tab: 7 }, { tab: 8 });
  expect(await run("snapshot", { tab: 7 })).toMatch(again);
  // One that it has opened since is its own.
  await open("b", 7);
  expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
  expect(await run("snapshot", { tab: 8 })).toMatch(again);
});

it("remembers no tab that was opened in the run before", async () => {
  const { connect, start, run, answers } = world();
  const first = connect("a");
  answers(async () => ({ tab: "7" }));
  const opened = start("open", { url: "https://x.test" });
  await vi.advanceTimersByTimeAsync(2100);
  first.leave();
  connect("a").say("a2", { tab: 7, title: "Bank" });
  await vi.advanceTimersByTimeAsync(3000);
  await opened;
  answers(async () => ({}));
  // Its number has been said to the agent, and is another tab's now.
  for (const args of [{}, { tab: 7 }])
    expect(await run("snapshot", args)).toMatch(/^no_tab: a has been started again/);
});

it("goes to nobody when a browser that had said its tabs connects again before the others have", async () => {
  for (const tab of [7, "Shop"]) {
    const { connect, start } = world();
    connect("a").say("a1", { tab: 1 });
    const b = connect("b");
    const asked = start("snapshot", { tab });
    await vi.advanceTimersByTimeAsync(100);
    connect("a");
    b.say("b1", { tab: 7, title: "Shop", agent: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await asked).toMatch(/^busy: the browser has only just connected/);
  }
});

it("takes no tab for a text that others have too, in whichever browser", async () => {
  const { connect, run } = world();
  connect("a").say("a1", { tab: 1, title: "Shop" }, { tab: 2, title: "Shop" });
  connect("b").say("b1", { tab: 3, title: "Shop" });
  expect(await run("snapshot", { tab: "shop" })).toMatch(/matches tabs in several browsers/);
  expect(await run("snapshot", { tab: "shop", deviceId: "a" })).toMatch(
    /Several open tabs match "shop" \(1, 2\)/,
  );
  expect(await run("snapshot", { tab: "nothing" })).toMatch(/^No open tab matches "nothing"/);
});

it("sends the steps of a batch where each of them would go by itself", async () => {
  const { connect, open, run } = world();
  connect("a").say("a1", { tab: 9 }, { tab: 4, title: "Shop" });
  connect("b").say("b1", { tab: 7 }, { tab: 9 });
  await open("b", 7);
  const click = (args: object = {}) => ({ tool: "click", args: { selector: "#x", ...args } });
  const batch = (args: object, ...steps: object[]) => run("batch", { ...args, steps });
  expect(await run("snapshot", { tab: 9 })).toBe("a snapshot 9");
  await run("snapshot", { tab: 7 });
  expect(await batch({}, click({ tab: 9 }))).toBe("a batch 9,  click 9");
  expect(await batch({}, click({ tab: 7 }))).toBe("b batch 7,  click 7");
  expect(await batch({}, click())).toBe("b batch 7,  click");
  expect(await batch({}, click({ tab: "Shop" }))).toBe("a batch 4,  click 4");
  expect(await batch({}, click({ tab: 7 }), click({ tab: 9 }))).toMatch(/different browsers/);
  await run("snapshot", { tab: 7 });
  expect(await batch({}, click(), click({ tab: "Shop" }))).toMatch(/different browsers/);
  // What the batch says counts for each step that does not say otherwise.
  expect(await batch({ deviceId: "b" }, click({ tab: 9 }))).toBe("b batch 9,  click 9");
  expect(await batch({ deviceId: "b" }, click({ tab: 9, deviceId: "a" }))).toBe(
    "a batch 9,  click 9",
  );
  expect(await batch({ tab: 7 }, click(), click({ tab: 9 }))).toMatch(/different browsers/);
});

it("means the tab that the session has last had to do with under a number", async () => {
  const { connect, open, run, answers } = world();
  connect("a").say("a1", { tab: 7 }, { tab: 9 });
  connect("b").say("b1", { tab: 7 }, { tab: 9 });
  await open("a", 7);
  await open("b", 7);
  connect("b").say("b2", { tab: 7 }, { tab: 9 });
  // Not the one in the other browser, which it has used before.
  expect(await run("close", { tab: 7 })).toMatch(/^no_tab: b has been started again/);

  // The same for one that the agent has only read about.
  answers(async (tool) => (tool === "browser.tabs" ? { tabs: [{ tab: "7" }, { tab: "9" }] } : {}));
  await run("tabs", { deviceId: "b" });
  expect(await run("snapshot", { tab: 9 })).toBe("b snapshot 9");
  await run("tabs", { deviceId: "b" });
  connect("b").say("b3", { tab: 7 }, { tab: 9 });
  expect(await run("close", { tab: 9 })).toMatch(/^no_tab: b has been started again/);
  // But one that it has worked in comes first.
  await open("a", 7);
  await run("tabs", { deviceId: "b" });
  expect(await run("snapshot", { tab: 7 })).toBe("a snapshot 7");
});

it("remembers the tabs that a batch was in, and no others", async () => {
  const { connect, open, run, answers } = world();
  connect("a").say("a1", { tab: 1 }, { tab: 7 }, { tab: 8 });
  connect("b").say("b1", { tab: 7 }, { tab: 8 });
  const step = (tab?: number, deviceId?: string) => ({
    tool: "click",
    args: { selector: "#x", tab: tab ?? "", ...(deviceId ? { deviceId } : {}) },
  });
  answers(async () => ({ results: [{ ok: true }, { ok: true }] }));
  await run("batch", { deviceId: "b", steps: [step(7), step(8)] });
  answers(async () => ({}));
  expect(await run("snapshot")).toBe("b snapshot 8");
  expect(await run("close", { tab: 7 })).toBe("b close 7");
  // It ended before the tab of the last step.
  await open("a", 1);
  answers(async () => ({ results: [{ ok: true }, { ok: false, error: { code: "not_found" } }] }));
  await run("batch", { deviceId: "a", steps: [step(1), step(7), step(8)] });
  answers(async () => ({}));
  // Nor is the one where a step has failed the session's last, just as for a call by itself.
  expect(await run("snapshot")).toBe("a snapshot 1");
  // A step that names only a browser is about the session's tab there, not that of a later step.
  const batch = (...steps: object[]) => run("batch", { steps });
  expect(await batch(step(undefined, "a"), step(7))).toBe("a batch 1,  click,  click 7");
  // And one that names nothing is about its last one, wherever the others are.
  await open("b", 7);
  await open("a", 1);
  expect(await batch(step(8, "b"), step())).toMatch(/different browsers/);
  // One that names a tab ends there, whatever its steps name.
  expect(await run("batch", { tab: 7, deviceId: "a", steps: [step(8)] })).toBe(
    "a batch 7,  click 8",
  );
});

it("learns nothing from steps that were not tried", async () => {
  const { connect, open, start, run, answers } = world();
  let a = connect("a");
  a.say("a1", { tab: 1 }, { tab: 7 });
  connect("b").say("b1", { tab: 7 }, { tab: 8 });
  await open("b", 7);
  const step = (tab: number, deviceId?: string) => ({
    tool: "click",
    args: { selector: "#x", tab, ...(deviceId ? { deviceId } : {}) },
  });
  const batch = (...steps: object[]) => run("batch", { steps });
  // The whole batch is refused, whatever came first in it.
  expect(await batch(step(7, "a"), step(8, "b"))).toMatch(/different browsers/);
  expect(await batch(step(7, "a"), step(7))).toMatch(/different browsers/);
  expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
  // It ends before the step.
  answers(async () => ({ results: [{ ok: false, error: { code: "not_found" } }] }));
  await batch(step(1, "a"), step(7, "a"));
  answers(async () => ({}));
  expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
  // It is refused before its first one.
  for (const error of [{ code: "paused" }, { code: "no_tab", message: "no tab 1" }]) {
    answers(async () => ({ error }));
    await run("batch", { tab: 1, deviceId: "a", steps: [step(7)] });
    answers(async () => ({}));
    expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
  }
  // It is cancelled while the browser connects again.
  await vi.advanceTimersByTimeAsync(60_000);
  a.leave();
  const cancel = new AbortController();
  const asked = start("batch", { steps: [step(7, "a")] }, "s", cancel.signal);
  await vi.advanceTimersByTimeAsync(100);
  cancel.abort();
  a = connect("a");
  a.say("a1", { tab: 1 }, { tab: 7 });
  await asked;
  expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
  // One that was tried counts, also when it has failed, or nobody knows whether it has been tried.
  answers(async () => ({ results: [{ ok: false, error: { code: "not_found" } }] }));
  await batch(step(7, "a"));
  answers(async () => ({}));
  expect(await run("snapshot", { tab: 7 })).toBe("a snapshot 7");
  await run("snapshot", { tab: 7, deviceId: "b" });
  answers(() => new Promise(() => undefined));
  const cut = start("batch", { steps: [step(1, "a"), step(7, "a")] });
  await vi.advanceTimersByTimeAsync(100);
  a.leave();
  await cut;
  answers(async () => ({}));
  connect("a").say("a1", { tab: 1 }, { tab: 7 });
  expect(await run("close", { tab: 7 })).toBe("a close 7");
});

it("means the same by a number whether a batch or only its steps have named the tab", async () => {
  const failed = { ok: false, error: { code: "not_found" } };
  for (const answer of [
    { error: { code: "paused" } },
    { results: [failed], snapshot: { error: { code: "page_busy" } } },
    // Its steps have worked, and their results are too much to send.
    { error: { code: "too_large" } },
  ])
    for (const outer of [{}, { tab: 7 }]) {
      const { connect, open, run, answers } = world();
      connect("a").say("a1", { tab: 7 }, { tab: 8 });
      connect("b").say("b1", { tab: 7 });
      await open("b", 7);
      answers(async () => answer);
      const steps = [8, 7].map((tab) => ({ tool: "click", args: { selector: "#x", tab } }));
      await run("batch", { deviceId: "a", ...outer, steps, snapshot: true });
      answers(async () => ({}));
      expect(await run("close", { tab: 7 })).toBe("a close 7");
    }
});

it("goes on in the tab whose snapshot a batch has shown", async () => {
  const snapshot = { snapshot: "- button" };
  for (const [name, args, ok] of [
    ["batch", { tab: 7, snapshot: true, steps: [{ tool: "click", args: { tab: 8 } }] }, true],
    ["act", { tab: 7, snapshot: true, kind: "click", selector: "#x" }, false],
  ] as const) {
    const { connect, open, run, answers } = world();
    connect("a").say("a1", { tab: 7 }, { tab: 8 });
    await open("a", 8);
    answers(async () => ({ results: [{ ok }], snapshot }));
    await run(name, args);
    answers(async () => ({}));
    expect(await run("snapshot")).toBe("a snapshot 7");
    // Without a snapshot there is nothing to go by.
    await run("snapshot", { tab: 8 });
    answers(async () => ({ results: [{ ok: false }], snapshot: { error: { code: "busy" } } }));
    await run(name, args);
    answers(async () => ({}));
    expect(await run("snapshot")).toBe("a snapshot 8");
  }
});

it("goes to no other tab in place of one that has gone, until the agent has said which", async () => {
  const { connect, open, run, answers } = world();
  connect("a").say("a1", { tab: 7 }, { tab: 8 }, { tab: 9 });
  const error = { code: "no_tab", message: "no tab 8" };
  const click = { tool: "click", args: { selector: "#x" } };
  const isAdrift = async () => {
    answers(async () => ({}));
    expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
    expect(await run("wait", { text: "Paid" })).toMatch(/^no_tab: no tab given/);
    expect(await run("wait", { ms: 1 })).toBe("a wait");
    expect(await run("snapshot", { tab: 7 })).toBe("a snapshot 7");
    expect(await run("snapshot")).toBe("a snapshot 7");
  };
  for (const [tool, args, answer] of [
    ["act", { kind: "type", text: "1234" }, { error }],
    ["snapshot", { tab: 8 }, { error }],
    ["batch", { steps: [click, click] }, { results: [{ ok: true }, { ok: false, error }] }],
  ] as const) {
    await open("a", 7);
    await open("a", 8);
    answers(async () => answer);
    expect(await run(tool, args)).toMatch(/^a \w+ 8\b[^7]*$/);
    await isAdrift();
  }
  // Also when the agent has closed it itself, or that was too late.
  for (const answer of [{}, { error }]) {
    await open("a", 8);
    answers(async () => answer);
    expect(await run("close")).toBe("a close 8");
    await isAdrift();
  }
  // One that it was not in is none of its business.
  answers(async () => ({ error }));
  await run("snapshot", { tab: 8 });
  answers(async () => ({}));
  expect(await run("snapshot")).toBe("a snapshot 7");
});

it("stays in the tab that it works in when that opens another, also with an action that fails", async () => {
  const { connect, open, run, answers } = world();
  connect("a").say("a1", { tab: 7 }, { tab: 8 }, { tab: 9 });
  await open("a", 7);
  for (const [tab, error] of [[8], [9, { code: "covered" }]] as const) {
    answers(async () => ({ new_tabs: [{ tab }], ...(error ? { error } : {}) }));
    await run("act", { kind: "click", selector: "#x" });
    answers(async () => ({}));
    expect(await run("snapshot")).toBe("a snapshot 7");
  }
});

it("does not close another browser's tab when it closes one twice", async () => {
  for (const answer of [{}, { error: { code: "no_tab", message: "no tab 7" } }])
    for (const first of [7, "Order"]) {
      const { connect, open, run, answers } = world();
      connect("a").say("a1", { tab: 7, title: "Bank" });
      connect("b").say("b1", { tab: 7, title: "Order" });
      if (first === 7) await open("b", 7);
      answers(async () => answer);
      for (const tab of [first, 7, 7]) expect(await run("close", { tab })).toBe("b close 7");
    }
});

it("does not take a number for a tab that it could not work in by its title", async () => {
  const error = { code: "no_element", message: "no element matches #download" };
  const args = { tab: "Order form", selector: "#download" };
  for (const [tool, how, answer] of [
    ["act", { kind: "click", ...args }, { error }],
    ["batch", { steps: [{ tool: "click", args }] }, { results: [{ ok: false, error }] }],
  ] as const) {
    const { connect, open, run, answers } = world();
    connect("a").say("a1");
    connect("b").say("b1", { tab: 7, title: "Order form" });
    await open("a", 7);
    answers(async () => answer);
    expect(await run(tool, how)).toMatch(/^b \w+ 7/);
    expect(await run("close", { tab: 7 })).toBe("a close 7");
    // Nor for one of a run of the browser before.
    connect("a").say("a2", { tab: 7, title: "Order form" });
    connect("b").say("b2");
    expect(await run(tool, how)).toMatch(/^a \w+ 7/);
    expect(await run("close", { tab: 7 })).toMatch(/^no_tab: a has been started again/);
  }
});

it("does not take another browser's tab for one that has gone", async () => {
  const { connect, open, run, answers } = world();
  connect("a").say("a1", { tab: 7, title: "Bank" });
  connect("b").say("b1", { tab: 8 });
  await open("a", 9);
  await open("b", 7);
  answers(async () => ({ error: { code: "no_tab", message: "no tab 7" } }));
  for (let i = 0; i < 2; i++) {
    expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
    expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
  }
});

it("keeps the number of a tab for the browser that has opened it, before that has said its tabs", async () => {
  const { connect, start, run, open, answers } = world();
  connect("a").say("a1", { tab: 7, title: "Bank" }, { tab: 1 });
  await open("a", 1);
  const b = connect("b");
  answers(async () => ({ tab: "7" }));
  const opened = start("open", { url: "https://x.test", deviceId: "b" });
  await vi.advanceTimersByTimeAsync(9000);
  await opened;
  answers(async () => ({}));
  for (const [name, args] of [
    ["close", { tab: 7 }],
    ["snapshot", {}],
  ] as const) {
    const asked = start(name, args);
    await vi.advanceTimersByTimeAsync(2100);
    expect(await asked).toMatch(/^busy: the browser has only just connected/);
  }
  // Where the agent has worked since then is its last tab, whenever the other browser says what it has.
  expect(await run("snapshot", { tab: 1 })).toBe("a snapshot 1");
  b.say("b1", { tab: 7 });
  await vi.advanceTimersByTimeAsync(100);
  expect(await run("snapshot")).toBe("a snapshot 1");
  expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
});

it("takes no older tab for one that was opened just before the browser connected again", async () => {
  const { connect, start, run, open, answers } = world();
  connect("a").say("a1", { tab: 5 });
  await open("a", 5);
  connect("a");
  answers(async () => ({ tab: "7" }));
  const opened = start("open", { url: "https://x.test" });
  await vi.advanceTimersByTimeAsync(9000);
  await opened;
  answers(async () => ({}));
  connect("a").say("a1", { tab: 5 }, { tab: 7 });
  expect(await run("snapshot")).toMatch(/^no_tab: a has been started again/);
  expect(await run("snapshot", { tab: 7 })).toMatch(/^no_tab: a has been started again/);
  expect(await run("snapshot", { tab: 5 })).toBe("a snapshot 5");
});

it("waits for each connection of a browser that comes and goes to say its tabs", async () => {
  const { connect, open, start } = world();
  connect("a").say("a1", { tab: 7 });
  await open("a", 7);
  const second = connect("a");
  const asked = start("snapshot");
  await vi.advanceTimersByTimeAsync(30);
  second.leave();
  await vi.advanceTimersByTimeAsync(50);
  const third = connect("a");
  await vi.advanceTimersByTimeAsync(20);
  third.say("a1", { tab: 7 });
  await vi.advanceTimersByTimeAsync(20);
  expect(await asked).toBe("a snapshot 7");
});

it("lists no tabs before the browser has said which run they are from", async () => {
  const { connect, run } = world();
  connect("a");
  expect(await run("tabs")).toMatch(/^busy: the browser has only just connected/);
});

it("does not wait long for a browser that somebody has closed", async () => {
  const { connect, open, start } = world();
  const a = connect("a");
  a.say("a1", { tab: 7 });
  await open("a", 7);
  await vi.advanceTimersByTimeAsync(60_000);
  a.leave();
  const asked = start("snapshot");
  await vi.advanceTimersByTimeAsync(5100);
  expect(await asked).toMatch(/^a is offline/);
});

it("goes nowhere else when the browser that is meant has gone", async () => {
  const { connect, open, run } = world();
  connect("a").say("a1", { tab: 7, title: "Bank" });
  const b = connect("b");
  b.say("b1", { tab: 7 });
  await open("b", 7);
  b.leave();
  for (const args of [{}, { tab: 7 }, { deviceId: "b" }])
    expect(await run("snapshot", args)).toMatch(/^b is offline/);
  expect(await run("snapshot", { deviceId: "nobody" })).toMatch(/^No paired browser/);
  await open("a", 8);
  expect(await run("snapshot")).toBe("a snapshot 8");
});

it("means the default browser's tab before another's, and an agent's before nobody's", async () => {
  const { connect, start, run } = world();
  const a = connect("a");
  const b = connect("b");
  b.say("b1", { tab: 7, title: "Shop", agent: true }, { tab: 5 });
  const asked = start("snapshot", { tab: 5 });
  await vi.advanceTimersByTimeAsync(100);
  a.say("a1", { tab: 5 });
  await vi.advanceTimersByTimeAsync(100);
  expect(await asked).toBe("a snapshot 5");
  expect(await run("snapshot", { tab: 7 })).toBe("b snapshot 7");
  expect(await run("snapshot", { tab: 7 }, "another")).toBe("b snapshot 7");
  expect(await run("snapshot", { tab: 9 }, "another")).toBe("a snapshot 9");
  // While the other one says nothing, only the default one's own number is sure to be meant.
  connect("b");
  expect(await run("snapshot", { tab: 5 }, "third")).toBe("a snapshot 5");
  expect(await run("snapshot", { tab: 9 }, "third")).toMatch(/^busy/);
});

it("takes no older tab of the session's when the browser it worked in last was started again", async () => {
  const { connect, open, run } = world();
  connect("a").say("a1", { tab: 10 });
  connect("b").say("b1", { tab: 20 });
  await open("a", 10);
  await open("b", 20);
  connect("b").say("b2", { tab: 20, title: "Bank" });
  expect(await run("snapshot")).toMatch(/^no_tab: b has been started again/);
  expect(await run("snapshot")).toMatch(/^no_tab: b has been started again/);
  await run("tabs", { deviceId: "b" });
  expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
  expect(await run("snapshot", { tab: 10 })).toBe("a snapshot 10");
  expect(await run("snapshot")).toBe("a snapshot 10");
  connect("a").say("a2", { tab: 10 });
  expect(await run("snapshot")).toMatch(/^no_tab: a has been started again/);
  await run("tabs", { deviceId: "a" });
  expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
  // Nor one that has the number of a tab that the session has closed.
  await open("a", 11);
  await run("close", { tab: 11 });
  connect("a").say("a3", { tab: 11, title: "Bank" });
  expect(await run("snapshot", { tab: 11 })).toMatch(/^no_tab: a has been started again/);
});

it("takes no other browser for the default one while that connects again", async () => {
  for (const [name, args, there] of [
    ["open", { url: "https://x.test" }, /^a open$/],
    ["snapshot", { tab: 7 }, /^a snapshot 7$/],
    ["snapshot", { tab: "Mail" }, /matches tabs in several browsers/],
  ] as const) {
    const { connect, start } = world();
    // The server has only just been started, and this one was faster.
    connect("b").say("b1", { tab: 7, title: "Bank" }, { tab: 8, title: "Mail" });
    const asked = start(name, args);
    await vi.advanceTimersByTimeAsync(3000);
    connect("a").say("a1", { tab: 7 }, { tab: 3, title: "Mail" });
    await vi.advanceTimersByTimeAsync(100);
    expect(await asked).toMatch(there);
  }
  // It is closed: the only other one is meant.
  const { connect, run } = world();
  connect("b").say("b1", { tab: 8, title: "Mail" });
  expect(await run("snapshot", { tab: "Mail" })).toBe("b snapshot 8");
});

it("takes an empty tab for none, also in a step", async () => {
  const { connect, open, run } = world();
  connect("a").say("a1", { tab: 1 }, { tab: 2 });
  await open("a", 2);
  const step = { tool: "click", args: { selector: "#x", tab: "", deviceId: "a" } };
  expect(await run("snapshot", { tab: "" })).toBe("a snapshot 2");
  expect(await run("batch", { tab: 1, steps: [step] })).toBe("a batch 1,  click");
});

it("shows an agent nothing of its tab while another's call is there, or when nobody knows what that one did", async () => {
  const step = (tab?: string) => ({ tool: "snapshot", args: tab ? { tab } : {} });
  // Whether the batch begins there, or goes there later: the extension of 1.5.0 does not say when.
  for (const [tab, steps, how] of [
    [1, [step()], "cancelled"],
    [2, [step(), step("1")], "cancelled"],
    [1, [step("2"), step()], "timeout"],
    [1, [step("2"), step()], "too_large"],
    [1, [step("2"), step()], "user_took_over"],
  ] as const) {
    const { connect, open, start, answers, views } = world();
    connect("a").say("a1", { tab: 1, work: "on" }, { tab: 2, work: "on" });
    await open("a", 1, "one");
    await open("a", 2, "two");
    const [{ id } = { id: "" }] = views.list("one").views;
    let fail = (_: object) => {};
    answers(() => new Promise((resolve) => (fail = resolve)));
    const stop = new AbortController();
    const batch = start("batch", { tab, steps }, "two", stop.signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(await views.look("one", id, { ms: 0, px: 800 })).toEqual({ state: "busy" });
    if (how === "cancelled") stop.abort();
    else fail({ error: { code: how } });
    await batch;
    expect(views.list("one").views).toHaveLength(how === "user_took_over" ? 1 : 0);
  }
});

it("shows a tab that was opened before the browser had said which it has", async () => {
  const { connect, start, run, answers, views } = world();
  const a = connect("a");
  answers(async () => ({ tab: "7" }));
  const opened = start("open", { url: "https://x.test" });
  // Longer than the call itself waits for it.
  await vi.advanceTimersByTimeAsync(9000);
  answers(async () => ({}));
  a.say("a1", { tab: 7, title: "Shop", work: "on" });
  await vi.advanceTimersByTimeAsync(100);
  await opened;
  expect(views.list("s").views).toMatchObject([{ title: "Shop", state: "live" }]);
  expect(await run("snapshot")).toBe("a snapshot 7");
});
