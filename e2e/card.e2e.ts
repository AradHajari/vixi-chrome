// The live preview's card in a chat that shows it as T3 Code does (chat.ts), with a real browser on both sides.
import type { FrameLocator } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { showAll, startChat } from "./chat";
import { startSite, startVixi, until } from "./harness";

let site: Awaited<ReturnType<typeof startSite>>;
let app: Awaited<ReturnType<typeof startVixi>>;
let chat: Awaited<ReturnType<typeof startChat>>;
beforeAll(async () => {
  [site, app] = await Promise.all([startSite(), startVixi({ VIXI_PREVIEW_HOST: "t3" })]);
  chat = await startChat(app, site.origin);
});
afterAll(async () => {
  await app?.close();
  await site?.close();
});

const text = (card: FrameLocator, id: string) => card.locator(id).innerText();
/** The line that is left of a card. */
const line = async (card: FrameLocator) => (await text(card, "#line")).replace(/\s+/g, " ").trim();
const pictures = (card: FrameLocator) => card.locator("img").count();
const open = (page: string, turn: string) =>
  chat.call("chrome_open", { url: `${site.origin}/${page}` }, turn);
const tabOf = ({ content }: Awaited<ReturnType<typeof open>>) => JSON.parse(content[0].text).tab;
const idOf = async (title: string): Promise<string> => {
  const { content } = await chat.call("chrome_tabs", {}, "a");
  return JSON.parse(content[0].text).tabs.find((one: { title: string }) => one.title === title).tab;
};
/** What the user does in the bar at the bottom of the tab. */
const press = (title: string, action: "takeover" | "handback") =>
  app.worker.evaluate(
    async ([name, op]) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.title === name)!;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id! },
        func: (action) => void chrome.runtime.sendMessage({ type: "vixi:ui", action }),
        args: [op],
      });
    },
    [title, action] as const,
  );

it("looking something up brings no card", async () => {
  await chat.call("chrome_status", {}, "a");
  await chat.call("chrome_tabs", {}, "a");
  expect(await chat.count()).toBe(0);
});

it("three tabs are one card, and it follows the agent", async () => {
  for (const page of ["moving", "form", "widgets"]) await open(page, "a");
  expect(await chat.count()).toBe(1);
  await chat.page.bringToFront();
  const card = chat.card(0);
  await until(async () => (await text(card, "#count")) === "3 of 3");
  await until(async () => (await text(card, "#title")) === "Fixture widgets");
  await until(async () => (await text(card, "#status")) === "Live");
  expect(await pictures(card)).toBe(1);
  // As wide as the chat, in the proportions of the tab.
  const { width, height } = (await card.locator("#stage").boundingBox())!;
  const frame = (await chat.page.locator("iframe").boundingBox())!;
  expect(width).toBeGreaterThan(frame.width - 8);
  expect(width / height).toBeGreaterThan(1.3);
});

it("shows them all, and the one that is picked until the user follows again", async () => {
  const card = chat.card(0);
  const focused = () => card.locator(":focus").getAttribute("id");
  await card.locator("#count").press("Enter");
  await until(async () => (await focused()) === "close");
  await until(async () => (await card.locator("#grid img").count()) === 3);
  await card.locator("#close").press("Escape");
  await until(async () => (await focused()) === "count");
  await card.locator("#count").press("Enter");
  await card.locator("#grid button").first().press("Enter");
  await until(async () => (await focused()) === "count");
  await card.locator("#follow").click();
  await showAll(card);
  await until(async () => (await card.locator("#grid img").count()) === 3);
  await card.locator("#grid button", { hasText: "Moving" }).click();
  await until(
    async () => (await text(card, "#title")) === "Moving" && (await pictures(card)) === 1,
  );
  expect(await text(card, "#count")).toBe("1 of 3");
  await chat.call("chrome_snapshot", {}, "a");
  expect(await text(card, "#title")).toBe("Moving");
  // Until there is a picture of the next one, nothing is called live.
  chat.blind("Fixture form");
  await card.locator("#next").click();
  expect(await text(card, "#title")).toBe("Fixture form");
  expect(await card.locator("#stage img.old").getAttribute("alt")).toBe("Moving");
  await until(async () => (await text(card, "#status")) === "Connecting");
  chat.blind(undefined);
  await until(async () => (await text(card, "#status")) === "Live");
  expect(await card.locator("#stage img").getAttribute("alt")).toBe("Fixture form");
  await card.locator("#follow").click();
  await until(async () => (await text(card, "#title")) === "Fixture widgets");
  expect(await card.locator("#follow").isVisible()).toBe(false);
});

it("says in the top line what the agent is doing, as the tab itself does, and no longer than that", async () => {
  const card = chat.card(0);
  await until(async () => (await text(card, "#status")) === "Live");
  await chat.call(
    "chrome_act",
    { action: "type", name: "Name", text: "Ada", tab: await idOf("Fixture form") },
    "a",
  );
  await until(async () => (await text(card, "#status")) === "Typing in Name", 3000);
  expect(await text(card, "#title")).toBe("Fixture form");
  await until(async () => (await text(card, "#status")) === "Live", 5000);
  await chat.call("chrome_snapshot", { tab: await idOf("Fixture widgets") }, "a");
  await until(async () => (await text(card, "#status")) === "Reading the page", 3000);
  await until(async () => (await text(card, "#title")) === "Fixture widgets");
});

it("goes from tab to tab with the steps of one call", async () => {
  const card = chat.card(0);
  const titles = ["Moving", "Fixture form", "Fixture widgets"];
  const steps = [];
  for (const title of titles) {
    const args = { tab: await idOf(title), text: "never there", timeout_ms: 2500 };
    steps.push({ tool: "wait", args });
  }
  const working = chat.call("chrome_batch", { steps, continueOnError: true }, "a");
  for (const title of titles) await until(async () => (await text(card, "#title")) === title, 5000);
  await working;
});

it("says of a small picture too when there is none any more", async () => {
  const card = chat.card(0);
  await showAll(card);
  await until(async () => (await card.locator("#grid img").count()) === 3);
  chat.blind("Moving");
  const tile = card.locator("#grid button", { hasText: "Moving" });
  await until(async () => (await tile.innerText()).includes("Reconnecting"), 15_000);
  expect(await card.locator("#grid img").count()).toBe(2);
  // Nor does the card call it live.
  await tile.click();
  await until(async () => (await text(card, "#held")).includes("Connecting"));
  expect(await pictures(card)).toBe(0);
  chat.blind(undefined);
  await until(async () => (await text(card, "#status")) === "Live");
  await card.locator("#follow").click();
  await until(async () => (await text(card, "#title")) === "Fixture widgets");
});

it("has no picture of a tab the user has taken, wherever there was one", async () => {
  const card = chat.card(0);
  await card.locator("#stage img:not(.old)").waitFor();
  const before = (await card.locator("#stage").boundingBox())!;
  await press("Fixture widgets", "takeover");
  await until(
    async () => (await card.locator("#held").isVisible()) && (await pictures(card)) === 0,
  );
  expect(await text(card, "#held")).toContain("You’re in control");
  // Nothing in the chat moves.
  expect((await card.locator("#stage").boundingBox())!.height).toBeCloseTo(before.height, 0);
  const bar = (await card.locator("header").boundingBox())!;
  await showAll(card);
  await until(async () => (await card.locator("#grid img").count()) === 2);
  expect((await card.locator("header").boundingBox())!.y).toBe(bar.y);
  const tile = card.locator("#grid button", { hasText: "Fixture widgets" });
  expect(await tile.getAttribute("aria-label")).toBe(
    "Fixture widgets, You’re in control, in use now",
  );
  // However long the user has it, that is no reason to call it lost.
  await new Promise((resolve) => setTimeout(resolve, 4500));
  expect(await card.locator("#grid [data-lost]").count()).toBe(0);
  await card.locator("#close").click();
  await press("Fixture widgets", "handback");
  await until(async () => (await pictures(card)) === 1);
});

it("keeps no picture while it is out of sight", async () => {
  const card = chat.card(0);
  const scroll = (y: number) =>
    chat.page.evaluate((top) => {
      document.body.style.paddingBottom = "3000px";
      scrollTo(0, top);
    }, y);
  for (const isGrid of [false, true]) {
    if (isGrid) await showAll(card);
    await until(async () => (await pictures(card)) === (isGrid ? 3 : 1));
    await scroll(2500);
    await until(async () => (await pictures(card)) === 0);
    await scroll(0);
  }
  await until(async () => (await pictures(card)) === 3);
  await card.locator("#close").click();
  await until(async () => (await pictures(card)) === 1);
});

const heightOf = async (card: FrameLocator) => (await card.locator("#card").boundingBox())!.height;
/** It is as it was, and nothing in it looks live. */
const isStill = async (card: FrameLocator, title: string) => {
  await until(async () => (await text(card, "#status")) === "Done");
  await until(async () => (await pictures(card)) === 1);
  expect(await text(card, "#title")).toBe(title);
  expect(await card.locator("#stage img:not(.old)").getAttribute("alt")).toBe(title);
  for (const id of ["#line", "#held", "#pages", "#follow"])
    expect(await card.locator(id).isVisible()).toBe(false);
  const dot = (element: Element) => getComputedStyle(element, "::before").display;
  expect(await card.locator("#status").evaluate(dot)).toBe("none");
};

it("a new reply has a new card, and the last one stays as it was", async () => {
  const old = chat.card(0);
  // The picture that stays is taken a moment after a call.
  await chat.call("chrome_snapshot", {}, "a");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await until(async () => (await text(old, "#status")) === "Live");
  const before = await heightOf(old);
  const source = () => old.locator("#stage img").getAttribute("src");
  const picture = await source();
  await chat.call("chrome_snapshot", {}, "b");
  expect(await chat.count()).toBe(2);
  const card = chat.card(1);
  await isStill(old, "Fixture widgets");
  expect(await heightOf(old)).toBe(before);
  expect(await source()).toBe(picture);
  await until(async () => (await pictures(card)) === 1);
  expect(await card.locator("#pages").isVisible()).toBe(false);
});

it("the picture that stays is there after scrolling, and when the chat is opened again", async () => {
  const old = chat.card(0);
  const before = await heightOf(old);
  await chat.page.evaluate(() => scrollTo(0, 2500));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await pictures(old)).toBe(1);
  await chat.page.evaluate(() => scrollTo(0, 0));
  await chat.again(0);
  await isStill(old, "Fixture widgets");
  expect(await heightOf(old)).toBeCloseTo(before, 0);
  const { width } = await old
    .locator("#stage img")
    .evaluate((image: HTMLImageElement) => ({ width: image.naturalWidth }));
  expect(width).toBe(1200);
});

it("keeps the picture when answers stop, says so, and goes on", async () => {
  const card = chat.card(1);
  chat.down("The network is down.");
  await until(async () => (await text(card, "#status")) === "Reconnecting");
  expect(await pictures(card)).toBe(1);
  chat.down(false);
  await until(async () => (await text(card, "#status")) === "Live");
});

it("stays when the agent has closed its tabs, and is a line when the chat's agent has stopped", async () => {
  const tabs = await app.worker.evaluate(async () =>
    (await chrome.tabs.query({})).filter((t) => /Moving|Fixture/.test(t.title!)).map((t) => t.id),
  );
  for (const tab of tabs) await chat.call("chrome_close", { tab }, "b");
  await isStill(chat.card(1), "Fixture widgets");
  const opened = [];
  for (const page of ["form", "widgets"]) opened.push(tabOf(await open(page, "c")));
  await until(async () => (await text(chat.card(2), "#title")) === "Fixture widgets");
  await until(async () => (await pictures(chat.card(2))) === 1);
  for (const tab of opened) await chat.call("chrome_close", { tab }, "c");
  await until(async () => (await text(chat.card(2), "#status")) === "Idle");
  chat.down("The app's thread is not running.");
  await until(async () => await chat.card(2).locator("#line").isVisible());
  expect(await line(chat.card(2))).toBe("Browser · Fixture widgets and 1 more · done");
  // One that was over before does not know of it, and stays.
  expect(await pictures(chat.card(1))).toBe(1);
  chat.down(false);
});

it("ends as a line with every name, also when that is said while all are shown", async () => {
  const opened = [];
  for (const page of ["form", "widgets"]) opened.push(tabOf(await open(page, "c2")));
  const card = chat.card(3);
  await until(async () => (await pictures(card)) === 1);
  await showAll(card);
  opened.push(tabOf(await open("moving", "c2")));
  await until(async () => (await card.locator("#grid img").count()) === 3);
  await press("Fixture widgets", "takeover");
  await until(async () => (await card.locator("#grid img").count()) === 2);
  chat.lost(true);
  await until(async () => await card.locator("#line").isVisible());
  expect(await line(card)).toBe("Browser · Moving and 2 more · done");
  // The arrow keys, which the frame still gets, have nothing left to turn.
  await card.locator("body").evaluate(() => {
    for (const key of ["ArrowRight", "ArrowRight"])
      dispatchEvent(new KeyboardEvent("keydown", { key }));
  });
  expect(await card.locator("#line").isVisible()).toBe(true);
  expect(await card.locator("#deck").isVisible()).toBe(false);
  await press("Fixture widgets", "handback");
  chat.lost(false);
  for (const tab of opened) await chat.call("chrome_close", { tab }, "c2");
});

it("leaves one line of a tab that the user has, and says what it is", async () => {
  const tab = tabOf(await open("form", "c3"));
  const card = chat.card(4);
  await until(async () => (await pictures(card)) === 1);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await press("Fixture form", "takeover");
  await until(async () => (await pictures(card)) === 0);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const other = tabOf(await open("widgets", "c4"));
  await until(async () => await card.locator("#line").isVisible());
  expect(await line(card)).toBe("Browser · Fixture form · done");
  await chat.again(4);
  await until(async () => await card.locator("#line").isVisible());
  expect(await pictures(card)).toBe(0);
  await press("Fixture form", "handback");
  for (const one of [tab, other]) await chat.call("chrome_close", { tab: one }, "c4");
});

it("says at least what it is about when its first answer does not come", async () => {
  chat.silent(true);
  await open("widgets", "d");
  const card = chat.card(6);
  await until(async () => (await text(card, "#title")) === "Fixture widgets");
  expect(await text(card, "#status")).toBe("Connecting");
  const frame = chat.page.locator("iframe").nth(6);
  await until(async () => (await frame.boundingBox())!.height < 100);
  chat.silent(false);
  await until(async () => (await pictures(card)) === 1);
  await until(async () => (await text(card, "#status")) === "Live");
  expect(chat.errors).toEqual([]);
});

it("shows no picture that is older than half a minute, also while a question is still open", async () => {
  await chat.page.clock.install();
  await open("widgets", "e");
  const card = chat.card(7);
  await until(async () => (await pictures(card)) === 1);
  chat.silent(true);
  await until(async () => (await text(card, "#status")) === "Reconnecting");
  expect(await pictures(card)).toBe(1);
  await chat.page.clock.runFor(30_000);
  await card.locator("#line").waitFor({ timeout: 3000 });
  expect(await pictures(card)).toBe(0);
  chat.silent(false);
  await until(async () => (await pictures(card)) === 1);
  // A computer that has slept for an hour is no reason to call it over.
  chat.silent(true);
  await chat.page.clock.pauseAt(Date.now() + 3_600_000);
  await until(async () => (await text(card, "#status")) === "Reconnecting");
  expect(await pictures(card)).toBe(0);
  expect(await card.locator("#line").isVisible()).toBe(false);
  await chat.page.clock.resume();
  chat.silent(false);
  await until(async () => (await pictures(card)) === 1);
  // Nor is a chat that nobody has looked at for as long.
  const hide = (isHidden: boolean) =>
    card.locator("html").evaluate((_, hidden) => {
      Object.defineProperty(document, "hidden", { get: () => hidden, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, isHidden);
  await hide(true);
  expect(await pictures(card)).toBe(0);
  chat.silent(true);
  await chat.page.clock.fastForward(3_600_000);
  await hide(false);
  await until(async () => (await text(card, "#held")).includes("Connecting"), 2000);
  expect(await card.locator("#line").isVisible()).toBe(false);
  chat.silent(false);
  await until(async () => (await pictures(card)) === 1);
  // Nor does one that was away for a moment only have its picture back before it is known to be allowed.
  await hide(true);
  chat.silent(true);
  await hide(false);
  await chat.page.clock.runFor(1000);
  expect(await pictures(card)).toBe(0);
  chat.silent(false);
  await until(async () => (await pictures(card)) === 1);
  expect(chat.errors).toEqual([]);
});
