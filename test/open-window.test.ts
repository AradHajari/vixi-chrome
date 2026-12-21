import { describe, expect, it } from "vitest";
import { agentTabCreateOptions, selectAgentWindow } from "../src/background/tools/index";

const win = (id: number, o: Partial<chrome.windows.Window> = {}) =>
  ({ id, type: "normal", incognito: false, ...o }) as chrome.windows.Window;

describe("browser.open window choice", () => {
  it("opens in the user's last focused window, not a new one", () => {
    expect(selectAgentWindow([win(1), win(2)], 2)?.id).toBe(2);
  });

  it("never picks an incognito or popup window, and falls back to any normal window", () => {
    const windows = [win(1, { incognito: true }), win(2, { type: "popup" }), win(3)];
    expect(selectAgentWindow(windows, 1)?.id).toBe(3);
    expect(selectAgentWindow(windows, undefined)?.id).toBe(3);
  });

  it("asks for a new window only when no normal window is open", () => {
    expect(selectAgentWindow([win(1, { incognito: true })], 1)).toBeUndefined();
  });

  it("opens in the background unless the agent was asked to show it", () => {
    expect(agentTabCreateOptions("https://example.com", 7, false)).toEqual({
      url: "https://example.com",
      windowId: 7,
      active: false,
    });
    expect(agentTabCreateOptions("https://example.com", 7, true).active).toBe(true);
  });
});
