import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CdpManager,
  DETACH_COOLDOWN_MS,
  PICTURE_MS,
  SCALED_PICTURE_MS,
} from "../src/background/tools/cdp";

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

  it("takes one picture of a tab at a time, whoever asks, and holds up nothing else", async () => {
    const sent: string[] = [];
    const answers: ((ok: boolean) => void)[] = [];
    const cdp = new CdpManager({
      ...fakeApi().api,
      sendCommand: ({ tabId }: { tabId: number }, method: string, p: { by?: string } = {}) => {
        if (p.by) sent.push(`${tabId} ${p.by}`);
        if (method !== "Page.captureScreenshot") return Promise.resolve({});
        return new Promise((resolve, reject) =>
          answers.push((ok) => (ok ? resolve({}) : reject(new Error("no picture")))),
        );
      },
    } as unknown as typeof chrome.debugger);
    const settled = () => new Promise((r) => setTimeout(r));
    await cdp.send(3, "Runtime.enable");
    const agent = cdp.send(3, "Page.captureScreenshot", { by: "agent" });
    const preview = cdp.peek(3, "Page.captureScreenshot", { by: "preview" });
    const last = cdp.send(3, "Page.captureScreenshot", { by: "agent again" });
    void cdp.send(4, "Page.captureScreenshot", { by: "other tab" });
    await cdp.send(3, "Runtime.evaluate", { by: "click" });
    await settled();
    expect(sent).toEqual(["3 agent", "3 click", "4 other tab"]);
    // One that fails lets the next one go on too.
    answers[0]!(false);
    await expect(agent).rejects.toThrow("no picture");
    await settled();
    expect(sent.slice(3)).toEqual(["3 preview"]);
    answers[2]!(true);
    await preview;
    await settled();
    expect(sent.slice(4)).toEqual(["3 agent again"]);
    answers[3]!(true);
    await last;
  });

  it("goes on without a picture that Chrome never answers, and waits longer for one at another scale", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      const cdp = new CdpManager({
        ...fakeApi().api,
        sendCommand: (_: unknown, method: string, p: { by?: string } = {}) => {
          if (p.by) sent.push(p.by);
          return method === "Page.captureScreenshot" ? new Promise(() => {}) : Promise.resolve({});
        },
      } as unknown as typeof chrome.debugger);
      cdp.pin(3);
      const picture = (by: string, p = {}) =>
        void cdp.send(3, "Page.captureScreenshot", { by, ...p }).catch(() => undefined);
      picture("whole page", { clip: {} });
      picture("second");
      picture("third");
      await vi.advanceTimersByTimeAsync(SCALED_PICTURE_MS - 1);
      expect(sent).toEqual(["whole page"]);
      // The time of each begins when it is sent, not when it was asked for.
      await vi.advanceTimersByTimeAsync(PICTURE_MS);
      expect(sent).toEqual(["whole page", "second"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual(["whole page", "second", "third"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes no picture in a new debugger session that was asked for in the one before", async () => {
    const sent: string[] = [];
    let answer = () => undefined as void;
    const cdp = new CdpManager({
      ...fakeApi().api,
      sendCommand: (_: unknown, method: string, p: { by?: string } = {}) => {
        if (p.by) sent.push(p.by);
        if (method !== "Page.captureScreenshot" || p.by === "new") return Promise.resolve({});
        return new Promise<object>((done) => (answer = () => done({})));
      },
    } as unknown as typeof chrome.debugger);
    const first = cdp.send(3, "Page.captureScreenshot", { by: "first" });
    await new Promise((r) => setTimeout(r));
    const preview = cdp.peek(3, "Page.captureScreenshot", { by: "preview" });
    const second = expect(preview).rejects.toThrow("debugger session ended");
    await new Promise((r) => setTimeout(r));
    await cdp.detach(3); // Stop, and then the next call
    cdp.pin(3);
    await cdp.send(3, "Page.captureScreenshot", { by: "new" });
    answer();
    await Promise.all([first.catch(() => undefined), second]);
    expect(sent).toEqual(["first", "new"]);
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
    expect(await cdp.ensure(3)).toBe(false);
    expect([attached, cdp.isAttached(3)]).toEqual([1, false]);
    cdp.pin(3); // the next call
    await mouse("mouseMoved", 1);
    expect(attached).toBe(2);
  });

  it("sends nothing when it was let go of while it was still attaching", async () => {
    const sent: string[] = [];
    let attached = () => undefined as void;
    const cdp = new CdpManager({
      ...fakeApi().api,
      attach: () => new Promise<void>((done) => (attached = done)),
      sendCommand: async (_: unknown, method: string) => void sent.push(method),
    } as unknown as typeof chrome.debugger);
    const click = cdp.send(3, "Input.dispatchMouseEvent", { type: "mousePressed" });
    const stop = cdp.detach(3);
    attached();
    await expect(click).rejects.toThrow("unavailable");
    await stop;
    expect(sent.filter((m) => m.startsWith("Input."))).toEqual([]);
  });

  it("lets go also while a dialog of the page is open, which answers no mouse event", async () => {
    let event: (source: { tabId: number }, method: string, params: object) => void = () => {};
    let detached = false;
    const cdp = new CdpManager({
      ...fakeApi().api,
      onEvent: { addListener: (f: typeof event) => (event = f) },
      detach: async () => void (detached = true),
      sendCommand: (_: unknown, method: string) =>
        method.startsWith("Input.") ? new Promise(() => undefined) : Promise.resolve({}),
    } as unknown as typeof chrome.debugger);
    await cdp.ensure(3);
    const press = cdp.send(3, "Input.dispatchMouseEvent", { type: "mousePressed" });
    await Promise.resolve(); // until it is sent
    await Promise.resolve();
    event({ tabId: 3 }, "Page.javascriptDialogOpening", { type: "alert", message: "Sure?" });
    await expect(press).rejects.toThrow("dialog is open");
    await cdp.detach(3);
    expect(detached).toBe(true);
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
      cdp.pin(1);
      cdp.unpin(1);
      expect(await cdp.ensure(1)).toBe(true);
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
