import { describe, expect, it, vi } from "vitest";
import { Dispatcher, ToolError, type ToolFn } from "../src/background/hnp";

function make(tools: Record<string, ToolFn>, opts: { paused?: boolean } = {}) {
  const notes: Array<[string, unknown]> = [];
  const activity: string[] = [];
  const d = new Dispatcher({
    tools,
    registerParams: () => ({ node_id: "dev", caps: ["browser"] }),
    notify: (m, p) => notes.push([m, p]),
    isPaused: () => !!opts.paused,
    onActivity: (a) => activity.push(`${a.phase}:${a.tool}${a.code ? `:${a.code}` : ""}`),
  });
  return { d, notes, activity };
}

const invoke = (id: unknown, params: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  ...(id === undefined ? {} : { id }),
  method: "tool.invoke",
  params,
});

describe("Dispatcher", () => {
  it("answers tool.invoke with {call_id, ok, result, truncated}", async () => {
    const { d, activity } = make({ "browser.tabs": async () => ({ tabs: [] }) });
    const r = await d.handle(invoke(1, { call_id: "c1", tool: "browser.tabs", args: {} }));
    expect(r).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { call_id: "c1", ok: true, result: { tabs: [] }, truncated: false },
    });
    expect(activity).toEqual(["start:browser.tabs", "end:browser.tabs"]);
  });

  it("flags truncated results", async () => {
    const { d } = make({ "browser.text": async () => ({ text: "x", truncated: true }) });
    const r = (await d.handle(invoke(1, { call_id: "c", tool: "browser.text" }))) as {
      result: { truncated: boolean };
    };
    expect(r.result.truncated).toBe(true);
  });

  it("also sends a tool.result notification when the invoke was a notification", async () => {
    const { d, notes } = make({ "browser.tabs": async () => ({ ok: 1 }) });
    const r = await d.handle(invoke(undefined, { call_id: "n1", tool: "browser.tabs" }));
    expect(r).toBeNull();
    expect(notes).toEqual([
      ["tool.result", { call_id: "n1", ok: true, result: { ok: 1 }, truncated: false }],
    ]);
  });

  it("maps ToolError to ok:false with the error code", async () => {
    const { d } = make({
      "browser.click": async () => {
        throw new ToolError("no_element", "stale ref");
      },
    });
    const r = (await d.handle(invoke(2, { call_id: "c", tool: "browser.click" }))) as {
      result: unknown;
    };
    expect(r.result).toEqual({
      call_id: "c",
      ok: false,
      result: { error: { code: "no_element", message: "stale ref" } },
      truncated: false,
    });
  });

  it("returns unknown_tool and paused", async () => {
    const { d } = make({ "browser.tabs": async () => ({}) });
    const u = (await d.handle(invoke(1, { call_id: "a", tool: "terminal" }))) as {
      result: { result: { error: { code: string } } };
    };
    expect(u.result.result.error.code).toBe("unknown_tool");
    const p = make({ "browser.tabs": async () => ({}) }, { paused: true });
    const r = (await p.d.handle(invoke(1, { call_id: "b", tool: "browser.tabs" }))) as {
      result: { ok: boolean; result: { error: { code: string } } };
    };
    expect(r.result.ok).toBe(false);
    expect(r.result.result.error.code).toBe("paused");
  });

  it("enforces the per-call timeout", async () => {
    vi.useFakeTimers();
    try {
      const seen: AbortSignal[] = [];
      const { d } = make({
        "browser.wait": (_a, ctx) => {
          seen.push(ctx.signal);
          return new Promise(() => {});
        },
      });
      const p = d.handle(invoke(1, { call_id: "t", tool: "browser.wait", timeout_s: 2 }));
      await vi.advanceTimersByTimeAsync(2001);
      const r = (await p) as { result: { result: { error: { code: string } } } };
      expect(r.result.result.error.code).toBe("timeout");
      expect(seen[0]!.aborted).toBe(true);
      expect(d.running.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a running call with tool.cancel", async () => {
    const { d } = make({ "browser.wait": () => new Promise(() => {}) });
    const p = d.handle(invoke(1, { call_id: "k", tool: "browser.wait" }));
    await new Promise((r) => setTimeout(r, 0));
    const c = await d.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tool.cancel",
      params: { call_id: "k" },
    });
    expect(c).toEqual({ jsonrpc: "2.0", id: 2, result: { call_id: "k", cancelled: true } });
    const r = (await p) as { result: { result: { error: { code: string } } } };
    expect(r.result.result.error.code).toBe("cancelled");
  });

  it("runs a call_id once: a repeat joins the running call, a later repeat gets the stored result", async () => {
    let runs = 0;
    let release!: (v: unknown) => void;
    const { d } = make({
      "browser.wait": () => {
        runs++;
        return new Promise((r) => {
          release = r;
        });
      },
    });
    const first = d.handle(invoke(1, { call_id: "dup", tool: "browser.wait" }));
    await new Promise((r) => setTimeout(r, 0));
    const second = d.handle(invoke(2, { call_id: "dup", tool: "browser.wait" }));
    await new Promise((r) => setTimeout(r, 0));
    release({ n: 1 });
    expect(await first).toMatchObject({
      id: 1,
      result: { call_id: "dup", ok: true, result: { n: 1 } },
    });
    expect(await second).toMatchObject({
      id: 2,
      result: { call_id: "dup", ok: true, result: { n: 1 } },
    });
    expect(await d.handle(invoke(3, { call_id: "dup", tool: "browser.wait" }))).toMatchObject({
      id: 3,
      result: { ok: true, result: { n: 1 } },
    });
    expect(runs).toBe(1);
  });

  it("rejects bad params, unknown methods and invalid requests", async () => {
    const { d } = make({ "browser.wait": () => new Promise(() => {}) });
    expect(await d.handle(invoke(3, { tool: "browser.wait" }))).toMatchObject({
      error: { code: -32602 },
    });
    expect(await d.handle({ jsonrpc: "2.0", id: 4, method: "nope" })).toMatchObject({
      error: { code: -32601 },
    });
    expect(await d.handle({ id: 5 })).toMatchObject({ error: { code: -32600 } });
    expect(await d.handle({ jsonrpc: "2.0", id: 6, method: "node.info" })).toMatchObject({
      result: { node_id: "dev" },
    });
    expect(await d.handle({ jsonrpc: "2.0", id: 7, method: "node.ping" })).toMatchObject({
      result: { ok: true },
    });
  });
});
