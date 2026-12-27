// Which browser and which tab a call goes to, with the real bridge, while browsers come, go and are started again.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Bridge, RETURN_MS, TABS_MS } from "../src/mcp/bridge";
import { chromeTools } from "../src/mcp/tools";

type Listed = { tab: number; title?: string; agent?: boolean };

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
        for (const step of steps) calls.push(`  ${step.tool.slice(8)} ${step.args.tab ?? ""}`);
        void answer(params.tool).then((result) => receive({ id, result: { ok: true, result } }));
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
            tabs: tabs.map(({ tab, title = "", agent }) => ({
              tabId: tab,
              title,
              url: `https://${deviceId}.test/`,
              active: false,
              ...(agent ? { agent } : {}),
            })),
          },
        }),
      leave: () => on.close!(),
    };
  };

  const tools = chromeTools({ bridge, store, codes: {}, distPath: "/x" } as never);
  const start = (name: string, args: object = {}, session = "s") => {
    calls.length = 0;
    return tools
      .find((tool) => tool.name === `chrome_${name}`)!
      .run(args as never, new AbortController().signal, session)
      .then(({ content }) => (calls.length ? calls.join() : (content[0] as { text: string }).text));
  };
  /** The same, with the time it takes gone by. */
  const run = async (name: string, args: object = {}, session = "s") => {
    const done = start(name, args, session);
    await vi.advanceTimersByTimeAsync(RETURN_MS + TABS_MS);
    return done;
  };
  const open = async (deviceId: string, tab: number, session = "s") => {
    answer = async () => ({ tab: String(tab) });
    await run("open", { url: "https://x.test", deviceId }, session);
    answer = async () => ({});
  };
  return { calls, connect, start, run, open, answers: (next: typeof answer) => (answer = next) };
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
    expect(await asked).toMatch(/^no_tab: the browser has been started again/);
  }
});

it("says once that a number was that of a tab in an earlier run", async () => {
  const { connect, open, run } = world();
  connect("a").say("a1", { tab: 7 });
  connect("b").say("b1", { tab: 7 });
  await open("b", 7);
  connect("b").say("b2", { tab: 7 });
  expect(await run("snapshot", { tab: 7 })).toMatch(/^no_tab: the browser has been started again/);
  expect(await run("snapshot", { tab: 7 })).toBe("a snapshot 7");

  await open("b", 7);
  connect("b").say("b3", { tab: 7 });
  expect(await run("snapshot", { tab: 7, deviceId: "b" })).toMatch(/^no_tab/);
  await open("b", 7);
  connect("b").say("b4", { tab: 7 });
  // Whoever has read the list since knows which one it is.
  await run("tabs");
  expect(await run("snapshot", { tab: 7, deviceId: "b" })).toBe("b snapshot 7");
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
  expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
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

it("takes no other browser's tab when several of the default one's have the text", async () => {
  const { connect, run } = world();
  connect("a").say("a1", { tab: 1, title: "Shop" }, { tab: 2, title: "Shop" });
  connect("b").say("b1", { tab: 3, title: "Shop" });
  expect(await run("snapshot", { tab: "shop" })).toMatch(/Several open tabs match "shop" \(1, 2\)/);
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
  expect(await batch({}, click())).toBe("b batch 7,  click ");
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
  const asked = start("snapshot", { tab: "Shop" });
  await vi.advanceTimersByTimeAsync(100);
  a.say("a1", { tab: 5, title: "Shop" });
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
  expect(await run("snapshot")).toMatch(/^no_tab: the browser has been started again/);
  expect(await run("snapshot")).toBe("a snapshot 10");
  connect("a").say("a2", { tab: 10 });
  expect(await run("snapshot")).toMatch(/^no_tab: the browser has been started again/);
  expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
  // A tab that the session has closed is not lost.
  await open("a", 11);
  await run("close", { tab: 11 });
  connect("a").say("a3");
  expect(await run("snapshot")).toMatch(/^no_tab: no tab given/);
});
