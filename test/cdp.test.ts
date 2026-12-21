// TST-ext-p2-005: Cancel on Chrome's debugging bar means stop.
import { describe, expect, it } from "vitest";
import { CdpManager } from "../src/background/tools/cdp";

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
  it("a user cancel is remembered as a stop (not just 'debugger unusable'), for a few minutes, per tab", () => {
    let t = 1_000;
    const f = fakeApi();
    const cdp = new CdpManager(f.api, 30_000, () => t);
    expect(cdp.userCancelled(7)).toBe(false);
    f.detach(7, "canceled_by_user");
    expect(cdp.userCancelled(7)).toBe(true);
    expect(cdp.usable(7)).toBe(false);
    expect(cdp.userCancelled(8)).toBe(false);
    t += 5 * 60_000 + 1;
    expect(cdp.userCancelled(7)).toBe(false);
  });
  it("another debugger or DevTools detaching is not a stop", () => {
    const f = fakeApi();
    const cdp = new CdpManager(f.api, 30_000, () => 1);
    f.detach(3, "replaced_with_devtools");
    expect(cdp.userCancelled(3)).toBe(false);
  });
});
