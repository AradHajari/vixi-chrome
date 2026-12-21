import { afterEach, describe, expect, it, vi } from "vitest";
import {
  selectWorkerWindow,
  workerTabCreateOptions,
  workerWindowCreateOptions,
} from "../src/background/tools/index";

const win = (id: number, tabs: number[], o: Partial<chrome.windows.Window> = {}) =>
  ({
    id,
    type: "normal",
    incognito: false,
    tabs: tabs.map((tabId) => ({ id: tabId })),
    ...o,
  }) as chrome.windows.Window;

describe("browser.open worker window selection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reuses a normal background window only when every tab is Vixi-opened", () => {
    const user = win(1, [10]);
    const worker = win(2, [20, 21]);
    expect(selectWorkerWindow([user, worker], new Set([20, 21]))).toBe(worker);
    expect(selectWorkerWindow([user, worker], new Set([20]))).toBeUndefined();
  });

  it("never selects incognito, non-normal, or empty windows as the worker", () => {
    expect(
      selectWorkerWindow(
        [win(1, [10], { incognito: true }), win(2, [20], { type: "popup" }), win(3, [])],
        new Set([10, 20]),
      ),
    ).toBeUndefined();
  });

  it("creates an unfocused worker window and activates new tabs only inside the reused worker", () => {
    expect(workerWindowCreateOptions("https://example.com")).toEqual({
      url: "https://example.com",
      focused: false,
    });
    expect(workerTabCreateOptions("https://example.com", 2)).toEqual({
      url: "https://example.com",
      windowId: 2,
      active: true,
    });
  });
});
