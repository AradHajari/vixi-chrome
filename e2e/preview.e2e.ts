import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { jpegSizeB64 } from "../src/background/tools/jpeg";
import type { Look, Seen } from "../src/preview/session";
import { startSite, startVixi, textOf } from "./harness";

// Looking at the tabs an agent works in, in a real browser: what the live preview shows, and what it must not do.
let site: Awaited<ReturnType<typeof startSite>>;
let app: Awaited<ReturnType<typeof startVixi>>;
beforeAll(async () => {
  [site, app] = await Promise.all([startSite(), startVixi()]);
});
afterAll(async () => {
  await app?.close();
  await site?.close();
});

const open = async (page: string) => {
  const r = await app.ok("chrome_open", { url: `${site.origin}/${page}` });
  return JSON.parse(textOf(r)).tab as string;
};
const viewOf = async (title: string) => {
  const view = (await app.srv.source.views()).views.find((v) => v.title === title);
  if (!view) throw new Error(`no view ${title}`);
  return view.id;
};
const { signal } = new AbortController();
const live = (look: Look) => {
  if (look.state !== "live") throw new Error(`it is ${look.state}`);
  return look;
};

it("sends a background tab at the rate it changes, then every pixel once it is still", async () => {
  await open("moving");
  await new Promise((r) => setTimeout(r, 500));
  const id = await viewOf("Moving");
  await app.ok("chrome_act", { kind: "click", name: "Start or stop" });
  let seen: Seen | undefined;
  let frames = 0;
  let width: number | undefined;
  const start = Date.now();
  while (Date.now() - start < 3000) {
    const look = live(await app.srv.source.look(id, { seen, ms: 1000, px: 1450 }, signal));
    seen = { hash: look.hash, sharp: look.sharp };
    if (!look.picture) continue;
    frames++;
    width = jpegSizeB64(look.picture.data)?.width;
  }
  // 25 a second is the most it sends.
  expect(frames).toBeGreaterThan(45);
  expect(width).toBe(1450);
  await app.ok("chrome_act", { kind: "click", name: "Start or stop" });
  let last: Look | undefined;
  for (let i = 0; i < 40 && !(last?.state === "live" && last.sharp && !last.picture); i++) {
    last = live(await app.srv.source.look(id, { seen, ms: 1000, px: 1450 }, signal));
    if (last.state === "live") seen = { hash: last.hash, sharp: last.sharp };
  }
  expect(last).toMatchObject({ state: "live", sharp: true });
});

it("shows the page at its size after screenshots of the whole of it", async () => {
  const tab = await open("moving");
  // Long and full of colour, so that a page drawn too small leaves white.
  const expression = `document.title = "Long";
    document.body.style.margin = 0;
    document.body.innerHTML = Array.from({ length: 600 }, (_, i) =>
      '<div style="float:left;width:12.5%;height:170px;background:hsl(' + i * 7 + ' 80% 50%)">' + i + "</div>").join("");
    1`;
  await app.ok("chrome_evaluate", { tab, expression });
  const id = await vi.waitFor(() => viewOf("Long"));
  let seen: Seen | undefined;
  const pictures: { mime: string; data: string }[] = [];
  let isOver = false;
  const looking = (async () => {
    while (!isOver) {
      const look = await app.srv.source.look(id, { seen, ms: 1000, px: 1450 }, signal);
      if (look.state !== "live") await new Promise((r) => setTimeout(r, 50));
      else seen = { hash: look.hash, sharp: look.sharp };
      if (look.state === "live" && look.picture) pictures.push(look.picture);
    }
  })();
  // At one of these moments the preview wants a picture of its own while the screenshot is being taken.
  for (let ms = 300; ms < 540; ms += 20) {
    await new Promise((r) => setTimeout(r, ms));
    await app.ok("chrome_screenshot", { tab, fullPage: true });
  }
  await new Promise((r) => setTimeout(r, 1500));
  isOver = true;
  await looking;
  const isWhole = await app.worker.evaluate(async (all) => {
    const answers = all.map(async ({ mime, data }) => {
      const image = await createImageBitmap(
        await (await fetch(`data:${mime};base64,${data}`)).blob(),
      );
      const g = new OffscreenCanvas(1, 1).getContext("2d")!;
      g.drawImage(image, -image.width * 0.75, -image.height * 0.6);
      return Math.min(...g.getImageData(0, 0, 1, 1).data) < 200;
    });
    return Promise.all(answers);
  }, pictures);
  expect(isWhole.length).toBeGreaterThan(3);
  expect(isWhole).not.toContain(false);
});
