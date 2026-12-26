// What an action waits for before it goes ahead (target.ts) and after it (settle.ts), against a page scripted here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolError } from "../src/background/dispatcher";
import { CdpUnavailable } from "../src/background/tools/cdp";
import { type Scope, withCdpAction } from "../src/background/tools/common";
import { TabLog } from "../src/background/tools/logs";
import * as page from "../src/background/tools/page";
import { settled } from "../src/background/tools/settle";
import { type Need, type Spec, ready } from "../src/background/tools/target";

const BUTTON = {
  ref: "e1",
  x: 50,
  y: 20,
  width: 80,
  height: 30,
  tag: "button",
  in_viewport: true,
  covered: null,
};
type Answer = Partial<typeof BUTTON> | Record<string, unknown> | ToolError;
const missing = new ToolError("no_element", "nothing here");

const setup = (tab: { status?: string } = {}) => {
  const log = new TabLog();
  vi.stubGlobal("chrome", {
    tabs: { get: async () => ({ id: 1, status: "complete", ...tab }) },
  });
  const s = {
    d: { cdp: { isAttached: () => true, hasLog: () => true, log: () => log } },
    t: { id: 1 },
    ctx: {},
    signal: new AbortController().signal,
  } as unknown as Scope;
  return { log, s, tab };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("what cannot go through the debugger goes without it, but not once the call was stopped", async () => {
  const stop = new AbortController();
  const s = { ...setup().s, signal: stop.signal };
  Object.assign(s.d.cdp, {
    usable: () => true,
    ensure: async () => true,
    sessionOf: () => 1,
    lockSession: () => () => undefined,
  });
  const byDebugger = async () => {
    throw new CdpUnavailable("gone");
  };
  const without = vi.fn(async () => "done");
  expect(await withCdpAction(s, "test", byDebugger, without)).toBe("done");
  const stopped = withCdpAction(
    s,
    "test",
    async () => {
      stop.abort(new ToolError("user_stopped", "stopped"));
      return byDebugger();
    },
    without,
  );
  await expect(stopped).rejects.toThrow("stopped");
  expect(without).toHaveBeenCalledTimes(1);
});

describe("an action waits for its element", () => {
  /** Runs `ready` against a page that answers `answer(ms since the start)`. */
  async function reached(
    answer: (ms: number, args: Record<string, unknown>) => Answer,
    o: { spec?: Spec | Spec[]; need?: Need; s?: Scope } = {},
  ) {
    const started = Date.now();
    vi.spyOn(page, "agentCall").mockImplementation(async (_tab, _fn, args) => {
      const a = answer(Date.now() - started, args ?? {});
      if (a instanceof ToolError) throw a;
      return { ...BUTTON, ...a } as never;
    });
    vi.spyOn(page, "agentCallAll").mockResolvedValue([]);
    const out = ready(o.s ?? setup().s, o.spec ?? { name: "Save" }, o.need).then(
      (el) => ({ el, error: undefined, ms: Date.now() - started }),
      (error: ToolError) => ({ el: undefined, error, ms: Date.now() - started }),
    );
    await vi.runAllTimersAsync();
    return out;
  }

  it("until it is there, on the screen, still, switched on and not covered", async () => {
    for (const not of [
      missing,
      { hidden: true },
      { in_viewport: false },
      { moving: true },
      { off: "disabled" },
      { off: "aria-disabled" },
      { covered: 'div "Loading"' },
    ]) {
      const r = await reached((ms) => (ms < 700 ? not : {}));
      expect(r.el, JSON.stringify(not)).toMatchObject({ x: 50, y: 20 });
      expect(r.ms).toBe(700);
    }
  });

  it("and otherwise says what is in the way, after two seconds, or one when that is a banner", async () => {
    for (const [answer, code, ms = 2000] of [
      [missing, "no_element"],
      [{ hidden: true }, "hidden"],
      [{ off: "disabled" }, "disabled"],
      [{ off: "no-pointer" }, "disabled"],
      [{ covered: 'div role="dialog" "Cookies"' }, "covered", 1000],
    ] as const) {
      const r = await reached(() => answer);
      expect(r.error?.code).toBe(code);
      expect(r.ms).toBe(ms);
    }
  });

  it("goes ahead with what still says it is off or moving, but can be clicked", async () => {
    expect((await reached(() => ({ off: "aria-disabled" }))).el).toBeDefined();
    expect((await reached(() => ({ moving: true }))).el).toBeDefined();
  });

  it("does not wait for a ref that is gone, or for what waiting cannot change", async () => {
    expect(await reached(() => missing, { spec: { ref: "e9" } })).toMatchObject({
      error: { code: "no_element" },
      ms: 0,
    });
    const ambiguous = new ToolError("ambiguous", "two match");
    expect(await reached(() => ambiguous)).toMatchObject({ error: ambiguous, ms: 0 });
  });

  it("waits up to five seconds while the page is still loading what it asked for", async () => {
    const { log, s } = setup();
    for (let i = 0; i < 3; i++)
      setTimeout(
        () =>
          log.onEvent("Network.requestWillBeSent", {
            requestId: String(i),
            type: "Fetch",
            request: { url: `https://shop.test/${i}` },
          }),
        i * 1500,
      );
    expect((await reached((ms) => (ms < 4000 ? missing : {}), { s })).ms).toBe(4000);
  });

  it("takes it as it is with force, and off or unseen where the action allows that", async () => {
    const bad = { covered: "div", off: "disabled", hidden: true };
    expect((await reached(() => bad, { need: { force: true } })).ms).toBe(0);
    expect((await reached(() => ({ hidden: true }), { need: { exists: true } })).ms).toBe(0);
    expect((await reached(() => ({ off: "disabled" }), { need: { evenOff: true } })).ms).toBe(0);
  });

  it("takes the first of several descriptions that is on the page", async () => {
    const r = await reached((_ms, a) => (a.name === "Large" ? { ref: "e7" } : missing), {
      spec: [{ name: "Size" }, { name: "Large", near: "Size" }],
    });
    expect(r.el).toMatchObject({ ref: "e7", by: { name: "Large" } });
  });
});

describe("an answer waits until the page is done with the action", () => {
  const took = async (p: Promise<unknown>) => {
    const started = Date.now();
    const done = p.then(() => Date.now() - started);
    await vi.runAllTimersAsync();
    return done;
  };
  const request = (log: TabLog, id: string, ms: number, type = "Fetch") => {
    log.onEvent("Network.requestWillBeSent", {
      requestId: id,
      type,
      request: { url: `https://shop.test/${id}` },
    });
    setTimeout(() => log.onEvent("Network.loadingFinished", { requestId: id }), ms);
  };

  it("for the requests it set off, and a moment to draw what they brought", async () => {
    const { log, s } = setup();
    request(log, "before", 2500);
    const since = log.lastSeq;
    request(log, "save", 800);
    const ms = await took(settled(s, since, 350));
    expect(ms).toBeGreaterThanOrEqual(900);
    expect(ms).toBeLessThan(1000);
  });

  it("but not long for one that takes long, and not at all when nothing happens", async () => {
    const { log, s } = setup();
    expect(await took(settled(s, log.lastSeq, 350))).toBe(350);
    const since = log.lastSeq;
    request(log, "report", 60_000);
    expect(await took(settled(s, since, 350))).toBeLessThanOrEqual(3100);
  });

  it("for the page to load, but not for the last tracker once its content is there", async () => {
    const { log, s, tab } = setup({ status: "loading" });
    tab.status = "loading";
    vi.stubGlobal("chrome", { tabs: { get: async () => ({ id: 1, ...tab }) } });
    setTimeout(() => log.onEvent("Page.domContentEventFired", {}), 1000);
    const ms = await took(settled(s, log.lastSeq));
    expect(ms).toBeGreaterThan(2000); // a second after its content
    expect(ms).toBeLessThan(2200);
  });

  it("not behind a dialog, which blocks the page", async () => {
    const { log, s } = setup();
    log.onEvent("Page.javascriptDialogOpening", { type: "confirm", message: "Delete?" });
    request(log, "x", 60_000);
    expect(await took(settled(s, 0, 50))).toBe(50);
  });
});
