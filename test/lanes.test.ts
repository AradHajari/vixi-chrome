import { describe, expect, it, vi } from "vitest";
import { createLanes } from "../src/mcp/lanes";
import { flush } from "./helpers";

/** Calls that end when told to, and which of them have started. */
function calls() {
  const inTurn = createLanes();
  const started: string[] = [];
  const end: Record<string, (e?: Error) => void> = {};
  const call = (id: string, name: string, args = {}, signal?: AbortSignal) =>
    inTurn(name, args, signal, () => {
      started.push(id);
      return new Promise<string>((resolve, reject) => {
        end[id] = (e) => (e ? reject(e) : resolve(id));
      });
    });
  return { started, end, call };
}

describe("several calls at once from one agent", () => {
  it("run in order in one tab, and side by side in different ones", async () => {
    const { started, end, call } = calls();
    const wait = call("wait", "chrome_wait", { tab: "1" });
    void call("shot", "chrome_screenshot", { tab: "1" });
    void call("other", "chrome_snapshot", { tab: 2 });
    await flush();
    expect(started).toEqual(["wait", "other"]);
    end.wait!();
    expect(await wait).toBe("wait");
    await flush();
    expect(started).toEqual(["wait", "other", "shot"]);
  });

  it("a batch whose steps name other tabs than its own has all of them", async () => {
    const { started, end, call } = calls();
    const steps = [{ tool: "click", args: { tab: "2", ref: "e1" } }];
    void call("batch", "chrome_batch", { tab: "1", steps });
    void call("click", "chrome_act", { tab: "2" });
    await flush();
    expect(started).toEqual(["batch"]);
    end.batch!();
    await flush();
    expect(started).toEqual(["batch", "click"]);
  });

  it("a call for the current tab waits for whatever may still change which one that is", async () => {
    const { started, end, call } = calls();
    void call("open a", "chrome_open", { url: "a.test" });
    void call("open b", "chrome_open", { url: "b.test" });
    void call("read", "chrome_snapshot");
    void call("tab 1", "chrome_snapshot", { tab: "1" });
    await flush();
    expect(started).toEqual(["open a", "open b"]);
    end["open a"]!();
    await flush();
    expect(started).toHaveLength(2);
    end["open b"]!();
    await flush();
    expect(started).toEqual(["open a", "open b", "read"]);
    end.read!();
    await flush();
    expect(started.at(-1)).toBe("tab 1");
  });

  it("a call that fails or is cancelled does not hold up the next one", async () => {
    const { started, end, call } = calls();
    const first = call("first", "chrome_act", { tab: "1" });
    const ac = new AbortController();
    void call("cancelled", "chrome_act", { tab: "1" }, ac.signal);
    ac.abort();
    await flush();
    expect(started).toEqual(["first", "cancelled"]); // it ends by itself, with the signal
    end.cancelled!();
    void call("next", "chrome_act", { tab: "1" });
    end.first!(new Error("covered"));
    await expect(first).rejects.toThrow("covered");
    await flush();
    expect(started.at(-1)).toBe("next");
  });

  it("status is answered at any time, and a dialog soon: an earlier call may hang on it", async () => {
    vi.useFakeTimers();
    try {
      const { started, call } = calls();
      void call("click", "chrome_act", { tab: "1" });
      void call("dialog", "chrome_dialog", { tab: "1" });
      void call("status", "chrome_status");
      await vi.advanceTimersByTimeAsync(1000);
      expect(started).toEqual(["status", "click"]);
      await vi.advanceTimersByTimeAsync(2100);
      expect(started.at(-1)).toBe("dialog");
    } finally {
      vi.useRealTimers();
    }
  });
});
