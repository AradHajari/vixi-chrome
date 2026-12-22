import { afterEach, describe, expect, it, vi } from "vitest";
import { CdpManager, DETACH_COOLDOWN_MS } from "../src/background/tools/cdp";

function fakeApi() {
  const listeners: Array<(source: { tabId?: number }, reason: string) => void> = [];
  const api = {
    attach: async () => undefined,
    detach: async () => undefined,
    sendCommand: async () => ({}),
    onDetach: { addListener: (f: (typeof listeners)[number]) => listeners.push(f) },
  };
  return {
    api: api as unknown as typeof chrome.debugger,
    detach: (tabId: number, reason: string) => listeners.forEach((f) => f({ tabId }, reason)),
  };
}

describe("CdpManager and the debugging bar", () => {
  it("cools down debugger re-attach on canceled_by_user without poisoning other tabs, and clearBlock restores it", () => {
    let t = 1_000;
    const f = fakeApi();
    const cdp = new CdpManager(f.api, 30_000, () => t);
    expect(cdp.usable(7)).toBe(true);
    f.detach(7, "canceled_by_user");
    expect(cdp.usable(7)).toBe(false);
    expect(cdp.usable(8)).toBe(true);
    t += DETACH_COOLDOWN_MS + 1;
    expect(cdp.usable(7)).toBe(true);

    f.detach(7, "canceled_by_user");
    expect(cdp.usable(7)).toBe(false);
    cdp.clearBlock(7);
    expect(cdp.usable(7)).toBe(true);
  });

  it("target_closed does not cool down re-attach", () => {
    const f = fakeApi();
    const cdp = new CdpManager(f.api, 30_000, () => 1);
    f.detach(3, "target_closed");
    expect(cdp.usable(3)).toBe(true);
  });

  it("once let go of a tab is not brought back by a call that was cut short, and leaves nothing pressed", async () => {
    const sent: string[] = [];
    let attached = 0;
    const cdp = new CdpManager({
      ...fakeApi().api,
      attach: async () => void attached++,
      sendCommand: async (_: unknown, method: string, p: { type?: string; x?: number } = {}) => {
        if (method.startsWith("Input.")) sent.push(`${p.type} ${p.x ?? ""}`.trim());
        return {};
      },
    } as unknown as typeof chrome.debugger);
    const mouse = (type: string, x: number) =>
      cdp.send(3, "Input.dispatchMouseEvent", { type, x, y: 5, button: "left" });
    cdp.pin(3);
    await cdp.send(3, "Input.dispatchKeyEvent", { type: "keyDown", code: "ShiftLeft" });
    await mouse("mousePressed", 10);
    await mouse("mouseMoved", 20);
    cdp.unpin(3);
    await cdp.detach(3); // Stop
    expect(sent.slice(3)).toEqual(["keyUp", "mouseReleased 20"]);
    await expect(mouse("mouseReleased", 20)).rejects.toThrow("unavailable");
    expect([attached, cdp.isAttached(3)]).toEqual([1, false]);
    cdp.pin(3); // the next call
    await mouse("mouseMoved", 1);
    expect(attached).toBe(2);
  });

  describe("keeps Chrome's debugging bar steady while the agent works", () => {
    afterEach(() => vi.useRealTimers());
    const setup = () => {
      vi.useFakeTimers();
      const detached: number[] = [];
      const api = {
        ...fakeApi().api,
        detach: async ({ tabId }: { tabId: number }) => void detached.push(tabId),
      } as unknown as typeof chrome.debugger;
      const cdp = new CdpManager(api, 30_000, () => Date.now(), 600_000);
      return { cdp, detached };
    };

    it("a tab Vixi opened stays attached between calls and detaches once Vixi has gone quiet", async () => {
      const { cdp, detached } = setup();
      await cdp.ensure(1);
      cdp.pin(1);
      cdp.unpin(1, true);
      await vi.advanceTimersByTimeAsync(300_000);
      await cdp.ensure(2);
      await vi.advanceTimersByTimeAsync(500_000);
      expect(cdp.isAttached(1)).toBe(true);
      expect(detached).not.toContain(1);
      await vi.advanceTimersByTimeAsync(100_001);
      expect(cdp.isAttached(1)).toBe(false);
      expect(detached).toContain(1);
    });

    it("forgets a linger once detached, so a later attach detaches after 30 s again", async () => {
      const { cdp } = setup();
      await cdp.ensure(1);
      cdp.pin(1);
      cdp.unpin(1, true);
      await cdp.detach(1);
      await cdp.ensure(1);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(cdp.isAttached(1)).toBe(false);
    });

    it("the watchdog lets go of a debugger it no longer tracks, and nothing else", async () => {
      const detached: number[] = [];
      const api = {
        ...fakeApi().api,
        getTargets: async () => [
          { attached: true, tabId: 4 },
          { attached: true, tabId: 5 },
          { attached: false, tabId: 6 },
        ],
        detach: async ({ tabId }: { tabId: number }) => void detached.push(tabId),
      } as unknown as typeof chrome.debugger;
      const cdp = new CdpManager(api, 30_000, () => 1);
      await cdp.ensure(5);
      await cdp.sweep();
      expect(detached).toEqual([4]);
    });

    it("after a service worker restart, takes back a debugger it still holds instead of calling it DevTools", async () => {
      const detached: number[] = [];
      const api = {
        ...fakeApi().api,
        attach: async () => {
          throw new Error("Another debugger is already attached to the tab with id: 9.");
        },
        getTargets: async () => [{ attached: true, tabId: 9 }],
        detach: async ({ tabId }: { tabId: number }) => void detached.push(tabId),
      } as unknown as typeof chrome.debugger;
      const cdp = new CdpManager(api, 30_000, () => 1);
      cdp.pin(9);
      await cdp.sweep();
      expect(detached).toEqual([]);
      expect(await cdp.ensure(9)).toBe(true);
      expect(cdp.usable(9)).toBe(true);
      expect(cdp.isAttached(9)).toBe(true);
    });

    it("the user's own tab still detaches 30 s after Vixi lets it go", async () => {
      const { cdp } = setup();
      await cdp.ensure(5);
      cdp.pin(5);
      cdp.unpin(5);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(cdp.isAttached(5)).toBe(false);
    });
  });
});
