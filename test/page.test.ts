// The way to the page agent (page.ts, frames.ts), against a chrome.scripting that is played here.
import { afterEach, describe, expect, it, vi } from "vitest";
import { outward } from "../src/background/tools/frames";
import { agentCall } from "../src/background/tools/page";

type Injection = {
  func?: { name: string };
  args?: unknown[];
  target: { allFrames?: boolean; frameIds?: number[] };
};
const play = (executeScript: (i: Injection) => unknown) =>
  vi.stubGlobal("chrome", { scripting: { executeScript: vi.fn(async (i) => executeScript(i)) } });
const calls = () => vi.mocked(chrome.scripting.executeScript).mock.calls.length;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a call to the page while it goes to another address", () => {
  const run = async (fn: Parameters<typeof agentCall>[1], frameId = 0) => {
    vi.useFakeTimers();
    const out = agentCall(1, fn, {}, frameId).then(
      (v) => v,
      (e: unknown) => e,
    );
    await vi.runAllTimersAsync();
    return out;
  };

  it("asks the new document", async () => {
    let n = 0;
    play(() => {
      n++;
      if (n === 1) return [{ result: undefined }];
      if (n === 2) throw new Error("Execution context was destroyed.");
      return [{ result: '{"ref":"e1"}' }];
    });
    expect(await run("resolve")).toEqual({ ref: "e1" });
  });

  it("says that the page is busy when that does not answer either, which can be waited for", async () => {
    play(() => [{ result: undefined }]);
    expect(await run("resolve")).toMatchObject({ code: "page_busy" });
  });

  it("does nothing twice", async () => {
    play(() => [{ result: undefined }]);
    expect(await run("click")).toMatchObject({ code: "invalid" });
    expect(calls()).toBe(1);
  });

  it("does not wait for a frame that is gone", async () => {
    play(() => {
      throw new Error("Frame with ID 7 was removed.");
    });
    expect(await run("resolve", 7)).toMatchObject({ code: "no_element" });
    expect(calls()).toBe(1);
  });
});

describe("the place of a frame", () => {
  const PAY = "https://bank.example/pay";
  const child = (key: string, ref: string, x: number) => ({
    ...{ key, ref, x, y: 10, width: 100, height: 50 },
    ...{ src: "", name: "", title: "", hidden: false, focused: false },
  });
  const page = (children: ReturnType<typeof child>[]) =>
    play((i) => {
      const [fn, args] = (i.args ?? []) as string[];
      if (fn === "reveal") {
        const { x, y } = JSON.parse(args!) as { x: number; y: number };
        return [{ result: JSON.stringify({ x, y: y - 10 }) }]; // the page scrolled by 10
      }
      const frame = (frameId: number, key: string, inner: unknown[] = []) => ({
        frameId,
        result: JSON.stringify({ key, url: PAY, title: "", top: !frameId, children: inner }),
      });
      return [frame(0, "top", children), frame(7, "a"), frame(8, "b")];
    });

  it("is added to a point in it, and says which iframe should be there", async () => {
    page([child("a", "e1", 100), child("b", "e2", 300)]);
    expect(await outward(1, 8, { x: 5, y: 5 })).toEqual([
      { frameId: 0, iframe: "e2", x: 305, y: 5 },
    ]);
    expect(await outward(1, 8, { x: 5, y: 5 }, true)).toMatchObject([{ x: 305, y: 15 }]);
  });

  it("is not known when two iframes claim to be it: a page could send a click elsewhere", async () => {
    // The third does not answer, and has the same address as the frame.
    page([child("a", "e1", 100), child("a", "e2", 300), { ...child("", "e3", 500), src: "/pay" }]);
    await expect(outward(1, 7, { x: 5, y: 5 })).rejects.toMatchObject({ code: "no_element" });
  });
});
