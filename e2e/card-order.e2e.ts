// The live preview's card when answers, pictures and the user's clicks cross.
import type { FrameLocator } from "playwright";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { showAll, startChat } from "./chat";
import { startSite, startVixi, until } from "./harness";

let site: Awaited<ReturnType<typeof startSite>>;
let app: Awaited<ReturnType<typeof startVixi>>;
let chat: Awaited<ReturnType<typeof startChat>>;
let card: FrameLocator;
let turns = 0;
beforeAll(async () => {
  [site, app] = await Promise.all([startSite(), startVixi({ VIXI_PREVIEW_HOST: "t3" })]);
  chat = await startChat(app, site.origin);
});
/** A new card with these tabs. */
const opened = async (...pages: string[]) => {
  for (const page of pages) {
    const url = `${site.origin}/${page}`;
    const { isError, content } = await chat.call("chrome_open", { url }, String(turns));
    if (isError) throw new Error(content[0].text);
  }
  card = chat.card((await chat.count()) - 1);
  await chat.page.bringToFront();
  await until(async () => (await status()) === "Live");
};
beforeEach(() => void turns++);
afterAll(async () => {
  expect(chat.errors).toEqual([]);
  await app?.close();
  await site?.close();
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const status = () => card.locator("#status").innerText();
const pictures = () => card.locator("img").count();
/** From now on: "wait" for pictures being decoded to be let go, "fail" the next one, or "go" on as always. */
const decoding = (what: "wait" | "fail" | "go") =>
  card.locator("html").evaluate((_, what) => {
    const own = window as any;
    const image = HTMLImageElement.prototype;
    // The card has a function called decode.
    own.realDecode ??= image.decode;
    own.letGo?.();
    const gate = new Promise<void>((resolve) => (own.letGo = resolve));
    image.decode = async function () {
      own.decodes = (own.decodes ?? 0) + 1;
      if (what === "fail") {
        image.decode = own.realDecode;
        throw new Error("not a picture");
      }
      if (what === "wait") await gate;
      return own.realDecode.call(this);
    };
  }, what);
const decodes = () => card.locator("html").evaluate(() => (window as any).decodes ?? 0);
/** Answers with what the card says instead of a picture at that very moment. */
const hide = (isHidden: boolean) =>
  card.locator("html").evaluate((_, hidden) => {
    Object.defineProperty(document, "hidden", { get: () => hidden, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    const held = document.getElementById("held")!;
    return { text: held.innerText, opacity: getComputedStyle(held).opacity };
  }, isHidden);

it("shows nothing that came before the chat was hidden once it is back", async () => {
  await opened("moving");
  await decoding("wait");
  const asked = chat.asked();
  // One picture is being decoded, and the next has come.
  await until(async () => (await decodes()) === 1 && chat.asked() > asked);
  await wait(500);
  chat.silent(true);
  await hide(true);
  await wait(700);
  // Nor that it is connecting, before anybody could read it.
  const text = "Connecting\nThe preview is on its way";
  expect(await hide(false)).toEqual({ text, opacity: "0" });
  const opacity = () => card.locator("#held").evaluate((held) => getComputedStyle(held).opacity);
  await until(async () => (await opacity()) === "1", 2000);
  await decoding("go");
  await wait(500);
  expect(await pictures()).toBe(0);
  chat.silent(false);
  await until(async () => (await status()) === "Live");
});

it("asks again for a picture that could not be decoded", async () => {
  await opened("form");
  const source = () => card.locator("#stage img").getAttribute("src");
  await wait(1500);
  const before = await source();
  await decoding("fail");
  await chat.call("chrome_evaluate", { expression: "document.body.style.background = 'red'" });
  await until(async () => (await decodes()) === 1);
  await until(async () => (await status()) === "Live" && (await source()) !== before, 5000);
});

it("says so at once when the tab that was picked is somebody else's", async () => {
  await opened("form", "widgets");
  await card.locator("#prev").click();
  await until(async () => (await status()) === "Live");
  let isFirst = true;
  chat.change(async ({ views, version }) => {
    if (!isFirst) await wait(3000);
    isFirst = false;
    const other = { ...views[1], hidden: "held" };
    return {
      state: "held",
      views: [other],
      view: other.id,
      current: other.id,
      version: version + 1,
    };
  });
  await until(async () => !isFirst, 6000);
  await until(async () => (await card.locator("#held").innerText()).includes("in control"), 1000);
  expect(await pictures()).toBe(0);
  expect(await card.locator("#title").innerText()).toBe("Fixture widgets");
  chat.change(undefined);
});

it("keeps no picture of a tab the user had when it was closed", async () => {
  await opened("form");
  chat.change(({ views, view, current, version }) => ({
    ...{ state: "idle", view, current, closed: [view], version: version + 1 },
    views: [{ ...views[0], hidden: "held" }],
  }));
  await until(async () => (await status()) === "Idle", 6000);
  expect(await pictures()).toBe(0);
  chat.change(undefined);
});

it("knows that a tab was closed, and not taken by the user, also while the browser lists its tabs", async () => {
  await opened("form");
  await app.worker.evaluate(async () => {
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const { getAll } = chrome.windows;
    const isGone = new Promise<void>((go) => chrome.tabs.onRemoved.addListener(() => go()));
    let lists = 0;
    // The list under way is done when the tab has just gone, and the one after it a while later.
    chrome.windows.getAll = (async () => {
      await isGone;
      if (lists++) await sleep(1000);
      chrome.windows.getAll = getAll;
      return getAll();
    }) as typeof getAll;
    const tabs = await chrome.tabs.query({ title: "Fixture form" });
    const other = await chrome.tabs.create({ active: false });
    await sleep(600);
    await chrome.tabs.remove(Math.max(...tabs.map(({ id }) => id!)));
    await sleep(1000);
    await chrome.tabs.remove(other.id!);
  });
  await until(async () => (await status()) === "Idle", 1000);
});

it("keeps the small pictures for as long as answers come, however slowly", async () => {
  await opened("form", "widgets", "moving");
  await showAll(card);
  await until(async () => (await card.locator("#grid img").count()) === 3);
  chat.change(async (answer) => (await wait(3000), answer));
  for (const end = Date.now() + 10_000; Date.now() < end; await wait(250)) {
    expect(await card.locator("#grid img").count()).toBe(3);
    expect(await card.locator("#grid").innerText()).not.toContain("Reconnecting");
  }
  // Without any answer each of them says so.
  chat.silent(true);
  await until(
    async () => (await card.locator("#grid").innerText()).split("Reconnecting").length === 4,
    12_000,
  );
  chat.change(undefined);
  chat.silent(false);
  await until(async () => (await card.locator("#grid img").count()) === 3);
});

it("goes on at once when all are closed while a small picture is being decoded", async () => {
  await opened("form", "widgets");
  await wait(1500);
  await decoding("wait");
  await showAll(card);
  await until(async () => (await decodes()) === 1);
  await card.locator("#close").click();
  const asked = chat.asked();
  await decoding("go");
  await until(async () => chat.asked() > asked, 300);
  await until(async () => (await status()) === "Live");
});

it("says of a small picture that is never one that it is on its way again, and shows the next that is", async () => {
  await opened("form", "widgets");
  await showAll(card);
  await until(async () => (await card.locator("#grid img").count()) === 2);
  let count = 0;
  chat.change((answer) => ({ ...answer, seen: `${++count}`, picture: { data: "AAAA" } }));
  const lost = async () => (await card.locator("#grid").innerText()).split("Reconnecting").length;
  await until(async () => (await lost()) === 3, 8000);
  chat.change(undefined);
  await until(async () => (await card.locator("#grid img").count()) === 2 && (await lost()) === 1);
});

it("says at once that the user has the last tab, when the others go while all are shown", async () => {
  await opened("form", "widgets");
  await showAll(card);
  let isFirst = true;
  chat.change(async (answer) => {
    if (!isFirst) await wait(3000);
    isFirst = false;
    const last = { ...answer.views.at(-1), hidden: "held" };
    return { ...answer, state: "held", views: [last], view: last.id, current: last.id };
  });
  await until(async () => (await card.locator("#held").innerText()).includes("in control"), 2500);
  chat.change(undefined);
});
