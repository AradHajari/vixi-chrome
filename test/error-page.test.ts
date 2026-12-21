// A site that did not load (Chrome's error page) is a failed browser.open, not an opened page.
import { afterEach, describe, expect, it, vi } from "vitest";
import { showsErrorPage } from "../src/background/tools/tabs";

const tab = (o: Partial<chrome.tabs.Tab>) =>
  ({ id: 7, status: "complete", url: "https://nope.invalid/", ...o }) as chrome.tabs.Tab;
const stub = (executeScript: () => Promise<unknown>) =>
  vi.stubGlobal("chrome", { scripting: { executeScript } });

describe("showsErrorPage", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sees a chrome-error:// url", async () => {
    stub(async () => [{}]);
    expect(await showsErrorPage(tab({ url: "chrome-error://chromewebdata/" }))).toBe(true);
  });
  it("sees a tab Chrome will not run a script in (url still the requested one)", async () => {
    stub(async () => {
      throw new Error("Frame with ID 0 is showing error page");
    });
    expect(await showsErrorPage(tab({}))).toBe(true);
  });
  it("a normal page, a loading tab and other script errors are not an error page", async () => {
    stub(async () => [{}]);
    expect(await showsErrorPage(tab({}))).toBe(false);
    expect(await showsErrorPage(tab({ status: "loading" }))).toBe(false);
    expect(await showsErrorPage(null)).toBe(false);
    stub(async () => {
      throw new Error("Cannot access contents of the page");
    });
    expect(await showsErrorPage(tab({}))).toBe(false);
  });
});
