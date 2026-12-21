import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentTabs, getTab, useAgentTabs } from "../src/background/tools/tabs";

// The user is looking at tab 10; Vixi opened 20 and 30.
function setup() {
  const store = new Map<string, unknown>();
  const kv = {
    get: async <T>(k: string) => store.get(k) as T | undefined,
    set: async (k: string, v: unknown) => void store.set(k, v),
    remove: async (k: string) => void store.delete(k),
  };
  const open = new Set([10, 20, 30]);
  vi.stubGlobal("chrome", {
    tabs: {
      get: async (id: number) =>
        open.has(id) ? { id, windowId: 1, active: id === 10 } : Promise.reject(new Error("no tab")),
      query: async () => [{ id: 10, windowId: 1, active: true }],
    },
  });
  const agent = new AgentTabs(kv);
  useAgentTabs(agent);
  return { agent, open };
}

describe("a tool called without a tab", () => {
  afterEach(() => {
    useAgentTabs(null);
    vi.unstubAllGlobals();
  });

  it("keeps every tab when two are opened at once", async () => {
    const { agent } = setup();
    await Promise.all([agent.add(20), agent.add(30)]);
    expect([...(await agent.ids())].sort()).toEqual([20, 30]);
  });

  it("uses the agent's current tab, then its newest open one, never the user's", async () => {
    const { agent, open } = setup();
    await agent.add(20);
    await agent.add(30);
    await agent.setCurrent(30);
    expect((await getTab(undefined)).id).toBe(30);
    open.delete(30);
    await agent.remove(30); // the agent closed its current tab
    expect((await getTab(undefined)).id).toBe(20);
  });

  it("refuses rather than act in the tab the user is looking at", async () => {
    setup();
    await expect(getTab(undefined)).rejects.toMatchObject({ code: "no_tab" });
  });
});
